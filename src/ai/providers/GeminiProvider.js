/**
 * Gemini REST API Sağlayıcısı (LlmProvider Uygulaması)
 *
 * - Yeni npm paketi kullanmaz; Node.js yerleşik fetch (keep-alive havuzu) + AbortController ile çalışır.
 * - API anahtarı URL sorgu parametresine DEĞİL yalnızca 'x-goog-api-key' başlığına konur,
 *   böylece hata mesajlarına veya ağ günlüklerine asla sızmaz.
 * - Güvenlik ayarları (HARM_CATEGORY_*) her çağrıda BLOCK_MEDIUM_AND_ABOVE olarak zorlanır.
 * - Düşünme (thinking) ayarı model ailesine göre doğru alana (thinkingBudget / thinkingLevel) çevrilir;
 *   desteklemeyen modelde gönderilmez veya HTTP 400'de bir kez kapatılıp bellekte önbelleğe alınır.
 * - Akışlı üretimde ilk-token zaman aşımı (FIRST_TOKEN_TIMEOUT_MS), parça arası duraksama
 *   (INTER_CHUNK_STALL_MS), toplam zaman aşımı (TOTAL_TIMEOUT_MS) ve dış AbortSignal desteklenir.
 */

const { LlmProvider } = require('./LlmProvider');
const { isThinkingUnsupportedError } = require('../errors');

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

const GEMINI_SAFETY_SETTINGS = Object.freeze([
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
]);

const SAFETY_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
]);

/**
 * Hata metninden olası API anahtarını silerek güvenli bir hata nesnesi üretir.
 */
function buildSafeProviderError(
  message,
  { status = 0, code = 'PROVIDER_ERROR', retryAfterMs = null, apiKey = '' } = {}
) {
  let cleanMsg = String(message || 'Sağlayıcı hatası');
  if (apiKey) {
    cleanMsg = cleanMsg.split(apiKey).join('[GİZLİ]');
  }
  cleanMsg = cleanMsg.replace(/AIza[0-9A-Za-z_-]{16,}/g, '[GİZLİ]');
  const err = new Error(cleanMsg.slice(0, 400));
  err.status = status;
  err.code = code;
  err.retryAfterMs = retryAfterMs;
  err.retryable =
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    code === 'TIMEOUT' ||
    code === 'TIMEOUT_FIRST_TOKEN' ||
    code === 'TIMEOUT_TOTAL' ||
    code === 'STALLED_STREAM' ||
    code === 'NETWORK_ERROR';
  return err;
}

/**
 * HTTP Retry-After başlığını milisaniyeye çevirir.
 */
function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const trimmed = String(headerVal).trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.min(60000, Math.max(200, Math.round(Number(trimmed) * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(60000, diff);
  }
  return null;
}

/**
 * Model adına ve düşünme (thinking) ayarına ('off' | 'low' | 'default') göre
 * Gemini generationConfig.thinkingConfig nesnesini oluşturur.
 * Desteklemeyen eski modellerde (1.5 / 2.0) veya 'default' modunda null döner (alan gönderilmez).
 */
function buildThinkingConfig(modelName, thinkingMode = 'off', unsupportedModels = null) {
  const mode = String(thinkingMode || 'off').trim().toLowerCase();
  if (mode === 'default') return null;

  const cleanModel = String(modelName || '').trim().replace(/^models\//, '').toLowerCase();
  if (!cleanModel) return null;
  if (unsupportedModels && unsupportedModels.has(cleanModel)) return null;

  // Gemini 1.x ve 2.0 aileleri thinkingConfig alanını desteklemez -> hiç gönderme
  if (/^gemini-(1\.|2\.0)/i.test(cleanModel)) {
    return null;
  }

  // Gemini 3+ ailesi: thinkingLevel alanı ('MINIMAL' | 'LOW')
  if (/^gemini-[3-9](\.|$)/i.test(cleanModel)) {
    if (mode === 'off') return { thinkingLevel: 'MINIMAL' };
    if (mode === 'low') return { thinkingLevel: 'LOW' };
    return null;
  }

  // Gemini 2.5 ailesi (ve diğer destekleyen modeller): thinkingBudget alanı (0 | 512)
  if (mode === 'off') return { thinkingBudget: 0 };
  if (mode === 'low') return { thinkingBudget: 512 };
  return null;
}

/**
 * Sağlayıcıdan bağımsız mesaj dizisini Gemini 'contents' yapısına dönüştürür.
 */
function toGeminiContents(messages = []) {
  const out = [];
  for (const m of messages) {
    if (!m || typeof m.text !== 'string' || !m.text.trim()) continue;
    const role = m.role === 'assistant' || m.role === 'model' ? 'model' : 'user';
    // Ardışık aynı roller gelirse tek içerikte birleştir (Gemini kuralı)
    if (out.length > 0 && out[out.length - 1].role === role) {
      out[out.length - 1].parts.push({ text: m.text });
    } else {
      out.push({ role, parts: [{ text: m.text }] });
    }
  }
  return out;
}

/**
 * Sağlayıcıdan bağımsız araç tanımlarını Gemini functionDeclarations biçimine çevirir.
 */
function toGeminiTools(tools = []) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return [
    {
      functionDeclarations: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    },
  ];
}

/**
 * Tek bir Gemini JSON yanıt nesnesinden metin, toolCalls, usage ve güvenlik durumunu çıkarır.
 */
function extractGeminiPayload(payload) {
  const promptBlockReason = payload?.promptFeedback?.blockReason || null;
  const candidate = Array.isArray(payload?.candidates) ? payload.candidates[0] : null;
  const finishReason = candidate?.finishReason || null;
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];

  let text = '';
  const toolCalls = [];
  let inlineImage = null;

  for (const part of parts) {
    if (typeof part?.text === 'string') {
      text += part.text;
    }
    if (part?.functionCall && part.functionCall.name) {
      toolCalls.push({
        name: String(part.functionCall.name),
        args: part.functionCall.args && typeof part.functionCall.args === 'object' ? part.functionCall.args : {},
      });
    }
    if (part?.inlineData?.data && part?.inlineData?.mimeType) {
      inlineImage = {
        data: String(part.inlineData.data),
        mimeType: String(part.inlineData.mimeType),
      };
    }
  }

  const u = payload?.usageMetadata || null;
  const usage = u
    ? {
        promptTokens: Number(u.promptTokenCount) || 0,
        outputTokens: Number(u.candidatesTokenCount) || 0,
        totalTokens:
          Number(u.totalTokenCount) ||
          (Number(u.promptTokenCount) || 0) + (Number(u.candidatesTokenCount) || 0),
      }
    : null;

  const blocked = Boolean(promptBlockReason) || SAFETY_FINISH_REASONS.has(String(finishReason || '').toUpperCase());
  const blockReason = promptBlockReason || (blocked ? finishReason : null);

  return {
    text,
    toolCalls,
    inlineImage,
    usage,
    finishReason,
    blocked,
    blockReason,
  };
}

class GeminiProvider extends LlmProvider {
  constructor(options = {}) {
    super({ name: 'gemini' });
    this.apiKey = String(options.apiKey || '').trim();
    this.baseUrl = String(options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.defaultTimeoutMs = Math.max(5000, Number(options.timeoutMs ?? 60000));
    this.defaultThinkingMode = String(options.thinkingMode || 'off').trim().toLowerCase();
    this._setTimeout = options.setTimeoutFn || setTimeout;
    this._clearTimeout = options.clearTimeoutFn || clearTimeout;
    // thinkingConfig alanında HTTP 400 veren modeller bellekte önbelleğe alınır
    this.unsupportedThinkingModels = new Set();
  }

  _buildRequestBody(request, { skipThinking = false } = {}) {
    const model = String(request.model || '').replace(/^models\//, '');
    const generationConfig = {
      maxOutputTokens: Math.max(1, Number(request.maxOutputTokens ?? 1100)),
      temperature: typeof request.temperature === 'number' ? request.temperature : 0.7,
    };

    if (!skipThinking) {
      const thinkingMode = request.thinkingMode !== undefined ? request.thinkingMode : this.defaultThinkingMode;
      const thinkingCfg = buildThinkingConfig(model, thinkingMode, this.unsupportedThinkingModels);
      if (thinkingCfg) {
        generationConfig.thinkingConfig = thinkingCfg;
      }
    }

    const body = {
      contents: toGeminiContents(request.messages || []),
      safetySettings: GEMINI_SAFETY_SETTINGS,
      generationConfig,
    };

    if (request.systemPrompt) {
      body.systemInstruction = {
        parts: [{ text: String(request.systemPrompt) }],
      };
    }

    const geminiTools = toGeminiTools(request.tools);
    if (geminiTools) {
      body.tools = geminiTools;
    }

    return body;
  }

  /**
   * İç ve dış AbortSignal'i birleştirip zaman aşımı gerekçesini doğru hata koduna çevirir.
   */
  _createAttemptAbortContext({ totalTimeoutMs, externalSignal = null }) {
    const controller = new AbortController();
    let abortReasonCode = null;
    let totalTimer = null;

    const triggerAbort = (reasonCode) => {
      if (!abortReasonCode) abortReasonCode = reasonCode;
      if (!controller.signal.aborted) {
        try {
          controller.abort(new Error(reasonCode));
        } catch {
          controller.abort();
        }
      }
    };

    const onExternalAbort = () => triggerAbort('ABORTED');
    if (externalSignal) {
      if (externalSignal.aborted) {
        triggerAbort('ABORTED');
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    if (totalTimeoutMs && totalTimeoutMs > 0) {
      totalTimer = this._setTimeout(() => triggerAbort('TIMEOUT_TOTAL'), totalTimeoutMs);
      totalTimer?.unref?.();
    }

    const cleanup = () => {
      if (totalTimer) {
        this._clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    };

    return {
      signal: controller.signal,
      triggerAbort,
      getAbortReason: () => abortReasonCode,
      cleanup,
    };
  }

  async _fetchWithAbortContext(url, init, abortCtx) {
    if (!this.apiKey) {
      throw buildSafeProviderError('API anahtarı yapılandırılmamış.', {
        status: 401,
        code: 'MISSING_API_KEY',
      });
    }
    if (typeof this.fetchImpl !== 'function') {
      throw buildSafeProviderError('Yerleşik fetch desteklenmiyor.', {
        status: 500,
        code: 'NO_FETCH',
      });
    }

    if (abortCtx.signal.aborted) {
      const reason = abortCtx.getAbortReason() || 'ABORTED';
      throw buildSafeProviderError(`İstek iptal edildi (${reason}).`, {
        status: reason === 'ABORTED' ? 0 : 504,
        code: reason,
        apiKey: this.apiKey,
      });
    }

    try {
      // Node.js 22 yerleşik fetch (undici) aynı baseUrl ana bilgisayarına keep-alive havuzuyla bağlanır
      const response = await this.fetchImpl(url, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
          ...(init.headers || {}),
        },
        signal: abortCtx.signal,
      });
      return response;
    } catch (err) {
      const reason = abortCtx.getAbortReason();
      if (reason === 'ABORTED') {
        throw buildSafeProviderError('İstek iptal edildi.', {
          status: 0,
          code: 'ABORTED',
          apiKey: this.apiKey,
        });
      }
      if (reason === 'TIMEOUT_FIRST_TOKEN' || reason === 'STALLED_STREAM' || reason === 'TIMEOUT_TOTAL') {
        throw buildSafeProviderError(`İstek zaman aşımına uğradı (${reason}).`, {
          status: 504,
          code: reason,
          apiKey: this.apiKey,
        });
      }
      const isAbort = err?.name === 'AbortError' || /TIMEOUT/i.test(String(err?.message || ''));
      throw buildSafeProviderError(
        isAbort ? 'İstek zaman aşımına uğradı.' : err?.message || 'Ağ hatası',
        {
          status: isAbort ? 504 : 0,
          code: isAbort ? 'TIMEOUT_TOTAL' : err?.cause?.code || err?.code || 'NETWORK_ERROR',
          apiKey: this.apiKey,
        }
      );
    }
  }

  async _readErrorResponse(response) {
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'));
    let rawBody = '';
    try {
      rawBody = await response.text();
    } catch {
      rawBody = '';
    }
    let parsedMsg = `HTTP ${response.status}`;
    let parsedStatus = null;
    try {
      const json = JSON.parse(rawBody);
      if (json?.error?.message) parsedMsg = `HTTP ${response.status}: ${json.error.message}`;
      if (json?.error?.status) parsedStatus = String(json.error.status);
    } catch {
      if (rawBody) parsedMsg = `HTTP ${response.status}: ${rawBody.slice(0, 200)}`;
    }
    const err = buildSafeProviderError(parsedMsg, {
      status: response.status,
      code: parsedStatus || `HTTP_${response.status}`,
      retryAfterMs,
      apiKey: this.apiKey,
    });
    // Ücretli kota / limit 0 tespiti (görsel modeli vb. için)
    err.isQuotaOrLimitZero =
      response.status === 429 ||
      response.status === 403 ||
      /quota|limit.*0|RESOURCE_EXHAUSTED|billing|permission_denied/i.test(parsedMsg);
    return err;
  }

  /**
   * Erişilebilir Gemini modellerini listeler.
   * - includeMetadata: false (varsayılan) -> 'models/' öneki temizlenmiş string[]
   * - includeMetadata: true -> { name, supportedGenerationMethods, deprecated, description }[]
   */
  async listModels({ timeoutMs = 12000, includeMetadata = false } = {}) {
    const url = `${this.baseUrl}/models?pageSize=100`;
    const abortCtx = this._createAttemptAbortContext({ totalTimeoutMs: timeoutMs });
    try {
      const response = await this._fetchWithAbortContext(url, { method: 'GET' }, abortCtx);
      if (!response.ok) {
        throw await this._readErrorResponse(response);
      }
      const data = await response.json();
      const list = Array.isArray(data?.models) ? data.models : [];

      if (includeMetadata) {
        return list
          .map((m) => {
            const name = String(m?.name || '').replace(/^models\//, '').trim();
            if (!name) return null;
            return {
              name,
              supportedGenerationMethods: Array.isArray(m?.supportedGenerationMethods)
                ? m.supportedGenerationMethods.map(String)
                : ['generateContent'],
              deprecated: Boolean(
                m?.deprecated === true ||
                  String(m?.state || '').toUpperCase() === 'DEPRECATED' ||
                  /\b(deprecated|discontinued|retired|shut\s*down)\b/i.test(String(m?.description || ''))
              ),
              description: String(m?.description || ''),
            };
          })
          .filter(Boolean);
      }

      return list
        .map((m) => String(m?.name || '').replace(/^models\//, '').trim())
        .filter(Boolean);
    } finally {
      abortCtx.cleanup();
    }
  }

  /**
   * Tek seferlik (non-streaming) metin yanıtı üretir.
   * thinkingConfig kaynaklı 400 hatasında o model için alanı kapatıp önbelleğe alır ve 1 kez yeniden dener.
   */
  async generate(request) {
    const model = String(request.model || '').replace(/^models\//, '');
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const timeoutMs = Number(request.timeoutMs ?? this.defaultTimeoutMs);

    const runOnce = async (skipThinking) => {
      const body = this._buildRequestBody({ ...request, model }, { skipThinking });
      const abortCtx = this._createAttemptAbortContext({
        totalTimeoutMs: timeoutMs,
        externalSignal: request.signal || null,
      });
      try {
        const response = await this._fetchWithAbortContext(
          url,
          { method: 'POST', body: JSON.stringify(body) },
          abortCtx
        );
        if (!response.ok) {
          throw await this._readErrorResponse(response);
        }
        const data = await response.json();
        const extracted = extractGeminiPayload(data);
        return {
          text: extracted.text,
          blocked: extracted.blocked,
          blockReason: extracted.blockReason,
          finishReason: extracted.finishReason,
          usage: extracted.usage,
          toolCalls: extracted.toolCalls,
          model,
        };
      } finally {
        abortCtx.cleanup();
      }
    };

    try {
      return await runOnce(false);
    } catch (err) {
      if (isThinkingUnsupportedError(err) && !this.unsupportedThinkingModels.has(model.toLowerCase())) {
        this.unsupportedThinkingModels.add(model.toLowerCase());
        return runOnce(true);
      }
      throw err;
    }
  }

  /**
   * SSE akışlı (streamGenerateContent?alt=sse) metin yanıtı üretir.
   * İlk-token zaman aşımı, parça arası duraksama, toplam zaman aşımı ve thinking 400 düşüşünü uygular.
   */
  async stream(request, onChunk = null) {
    const model = String(request.model || '').replace(/^models\//, '');
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const timeoutMs = Number(request.timeoutMs ?? this.defaultTimeoutMs);
    const firstTokenTimeoutMs =
      typeof request.firstTokenTimeoutMs === 'number' && request.firstTokenTimeoutMs > 0
        ? request.firstTokenTimeoutMs
        : null;
    const interChunkStallMs =
      typeof request.interChunkStallMs === 'number' && request.interChunkStallMs > 0
        ? request.interChunkStallMs
        : null;

    const runOnce = async (skipThinking) => {
      const body = this._buildRequestBody({ ...request, model }, { skipThinking });
      const abortCtx = this._createAttemptAbortContext({
        totalTimeoutMs: timeoutMs,
        externalSignal: request.signal || null,
      });

      let firstTokenTimer = null;
      let stallTimer = null;
      let gotFirstContent = false;

      const clearFirstTokenTimer = () => {
        if (firstTokenTimer) {
          this._clearTimeout(firstTokenTimer);
          firstTokenTimer = null;
        }
      };

      const clearStallTimer = () => {
        if (stallTimer) {
          this._clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      const resetStallTimer = () => {
        clearStallTimer();
        if (interChunkStallMs && gotFirstContent) {
          stallTimer = this._setTimeout(() => abortCtx.triggerAbort('STALLED_STREAM'), interChunkStallMs);
          stallTimer?.unref?.();
        }
      };

      if (firstTokenTimeoutMs) {
        firstTokenTimer = this._setTimeout(
          () => abortCtx.triggerAbort('TIMEOUT_FIRST_TOKEN'),
          firstTokenTimeoutMs
        );
        firstTokenTimer?.unref?.();
      }

      try {
        const response = await this._fetchWithAbortContext(
          url,
          { method: 'POST', body: JSON.stringify(body) },
          abortCtx
        );
        if (!response.ok) {
          clearFirstTokenTimer();
          throw await this._readErrorResponse(response);
        }

        let accumulated = '';
        let blocked = false;
        let blockReason = null;
        let finishReason = null;
        let usage = null;
        const toolCalls = [];

        const markContentProgress = () => {
          if (!gotFirstContent) {
            gotFirstContent = true;
            clearFirstTokenTimer();
          }
          resetStallTimer();
        };

        const processEventData = async (jsonStr) => {
          const trimmed = String(jsonStr || '').trim();
          if (!trimmed || trimmed === '[DONE]') return;
          let parsed;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            return;
          }
          const ext = extractGeminiPayload(parsed);
          if (ext.blocked) {
            blocked = true;
            blockReason = ext.blockReason || blockReason;
            markContentProgress();
          }
          if (ext.finishReason) finishReason = ext.finishReason;
          if (ext.usage) usage = ext.usage;
          if (ext.toolCalls.length > 0) {
            toolCalls.push(...ext.toolCalls);
            markContentProgress();
          }
          if (ext.text) {
            markContentProgress();
            accumulated += ext.text;
            if (typeof onChunk === 'function') {
              await onChunk(ext.text, accumulated);
            }
          }
        };

        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';

          // Abort gerçekleşirse okuyucuyu da iptal et (askıda kalmayı kesin önle)
          const cancelReaderOnAbort = () => {
            try {
              reader.cancel().catch(() => {});
            } catch {
              // yoksay
            }
          };
          abortCtx.signal.addEventListener('abort', cancelReaderOnAbort, { once: true });

          try {
            while (true) {
              if (abortCtx.signal.aborted) {
                const reason = abortCtx.getAbortReason() || 'ABORTED';
                throw buildSafeProviderError(`Akış durduruldu (${reason}).`, {
                  status: reason === 'ABORTED' ? 0 : 504,
                  code: reason,
                  apiKey: this.apiKey,
                });
              }

              const { value, done } = await reader.read();
              if (abortCtx.signal.aborted) {
                const reason = abortCtx.getAbortReason() || 'ABORTED';
                throw buildSafeProviderError(`Akış durduruldu (${reason}).`, {
                  status: reason === 'ABORTED' ? 0 : 504,
                  code: reason,
                  apiKey: this.apiKey,
                });
              }
              if (done) break;

              buffer += decoder.decode(value, { stream: true });
              let newlineIdx = buffer.indexOf('\n');
              while (newlineIdx !== -1) {
                const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
                buffer = buffer.slice(newlineIdx + 1);
                if (line.startsWith('data:')) {
                  await processEventData(line.slice(5));
                }
                newlineIdx = buffer.indexOf('\n');
              }
            }

            if (buffer.trim()) {
              for (const line of buffer.split(/\r?\n/)) {
                if (line.startsWith('data:')) {
                  await processEventData(line.slice(5));
                }
              }
            }
          } finally {
            abortCtx.signal.removeEventListener('abort', cancelReaderOnAbort);
          }
        } else {
          const fullText = await response.text();
          if (fullText.includes('data:')) {
            for (const line of fullText.split(/\r?\n/)) {
              if (line.startsWith('data:')) {
                await processEventData(line.slice(5));
              }
            }
          } else {
            await processEventData(fullText);
          }
        }

        return {
          text: accumulated,
          blocked,
          blockReason,
          finishReason,
          usage,
          toolCalls,
          model,
        };
      } catch (err) {
        const reason = abortCtx.getAbortReason();
        if (reason && (!err.code || err.name === 'AbortError')) {
          throw buildSafeProviderError(`Akış kesildi (${reason}).`, {
            status: reason === 'ABORTED' ? 0 : 504,
            code: reason,
            apiKey: this.apiKey,
          });
        }
        throw err;
      } finally {
        clearFirstTokenTimer();
        clearStallTimer();
        abortCtx.cleanup();
      }
    };

    try {
      return await runOnce(false);
    } catch (err) {
      if (isThinkingUnsupportedError(err) && !this.unsupportedThinkingModels.has(model.toLowerCase())) {
        this.unsupportedThinkingModels.add(model.toLowerCase());
        return runOnce(true);
      }
      throw err;
    }
  }

  /**
   * Yalnızca sağlıksız modellerin toparlandığını doğrulamak için 1-token hafif sağlık yoklaması.
   */
  async probeModel(model, { timeoutMs = 6000 } = {}) {
    return this.generate({
      model,
      messages: [{ role: 'user', text: 'ok' }],
      maxOutputTokens: 1,
      timeoutMs,
      thinkingMode: 'off',
    });
  }

  /**
   * Gemini görsel üretim modeli ile görsel üretir (yalnızca bellek içi Buffer döner; diske YAZMAZ).
   */
  async generateImage({ prompt, aspectRatio = '1:1', model = 'gemini-3.1-flash-image-preview', timeoutMs = 45000 }) {
    const cleanModel = String(model).replace(/^models\//, '');
    const url = `${this.baseUrl}/models/${encodeURIComponent(cleanModel)}:generateContent`;

    const safeRatio = ['1:1', '16:9', '9:16', '4:3', '3:4'].includes(String(aspectRatio))
      ? String(aspectRatio)
      : '1:1';

    const body = {
      contents: [
        {
          role: 'user',
          parts: [{ text: String(prompt || '').slice(0, 1000) }],
        },
      ],
      safetySettings: GEMINI_SAFETY_SETTINGS,
      generationConfig: {
        responseModalities: ['IMAGE', 'TEXT'],
        imageConfig: {
          aspectRatio: safeRatio,
        },
      },
    };

    const abortCtx = this._createAttemptAbortContext({ totalTimeoutMs: timeoutMs });
    try {
      const response = await this._fetchWithAbortContext(
        url,
        { method: 'POST', body: JSON.stringify(body) },
        abortCtx
      );
      if (!response.ok) {
        throw await this._readErrorResponse(response);
      }

      const data = await response.json();
      const ext = extractGeminiPayload(data);
      if (ext.blocked) {
        return {
          blocked: true,
          blockReason: ext.blockReason || 'SAFETY',
          buffer: null,
          mimeType: null,
          usage: ext.usage,
        };
      }

      if (!ext.inlineImage?.data) {
        throw buildSafeProviderError('Model görsel verisi döndürmedi.', {
          status: 502,
          code: 'NO_IMAGE_DATA',
        });
      }

      const buffer = Buffer.from(ext.inlineImage.data, 'base64');
      return {
        blocked: false,
        blockReason: null,
        buffer,
        mimeType: ext.inlineImage.mimeType || 'image/png',
        usage: ext.usage,
      };
    } finally {
      abortCtx.cleanup();
    }
  }
}

module.exports = {
  GeminiProvider,
  GEMINI_SAFETY_SETTINGS,
  parseRetryAfterMs,
  buildThinkingConfig,
  toGeminiContents,
  extractGeminiPayload,
  buildSafeProviderError,
};
