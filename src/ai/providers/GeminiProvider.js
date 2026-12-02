/**
 * Gemini REST API Sağlayıcısı (LlmProvider Uygulaması)
 *
 * - Yeni npm paketi kullanmaz; Node.js yerleşik fetch + AbortSignal ile çalışır.
 * - API anahtarı URL sorgu parametresine DEĞİL yalnızca 'x-goog-api-key' başlığına konur,
 *   böylece hata mesajlarına veya ağ günlüklerine asla sızmaz.
 * - Güvenlik ayarları (HARM_CATEGORY_*) her çağrıda BLOCK_MEDIUM_AND_ABOVE olarak zorlanır.
 */

const { LlmProvider } = require('./LlmProvider');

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
function buildSafeProviderError(message, { status = 0, code = 'PROVIDER_ERROR', retryAfterMs = null, apiKey = '' } = {}) {
  let cleanMsg = String(message || 'Sağlayıcı hatası');
  if (apiKey) {
    cleanMsg = cleanMsg.split(apiKey).join('[GİZLİ]');
  }
  cleanMsg = cleanMsg.replace(/AIza[0-9A-Za-z_-]{16,}/g, '[GİZLİ]');
  const err = new Error(cleanMsg.slice(0, 400));
  err.status = status;
  err.code = code;
  err.retryAfterMs = retryAfterMs;
  err.retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || code === 'TIMEOUT';
  return err;
}

/**
 * HTTP Retry-After başlığını milisaniyeye çevirir.
 */
function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const trimmed = String(headerVal).trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.min(60000, Math.max(500, Math.round(Number(trimmed) * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diff = dateMs - Date.now();
    if (diff > 0) return Math.min(60000, diff);
  }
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
    this.defaultTimeoutMs = Math.max(5000, Number(options.timeoutMs ?? 45000));
  }

  _buildRequestBody(request) {
    const body = {
      contents: toGeminiContents(request.messages || []),
      safetySettings: GEMINI_SAFETY_SETTINGS,
      generationConfig: {
        maxOutputTokens: Math.max(64, Number(request.maxOutputTokens ?? 1500)),
        temperature: typeof request.temperature === 'number' ? request.temperature : 0.7,
      },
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

  async _fetchWithTimeout(url, init, timeoutMs = this.defaultTimeoutMs) {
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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('TIMEOUT')), timeoutMs);
    timer?.unref?.();

    try {
      const response = await this.fetchImpl(url, {
        ...init,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
          ...(init.headers || {}),
        },
        signal: controller.signal,
      });
      return response;
    } catch (err) {
      const isAbort = err?.name === 'AbortError' || String(err?.message || '').includes('TIMEOUT');
      throw buildSafeProviderError(
        isAbort ? 'İstek zaman aşımına uğradı.' : err?.message || 'Ağ hatası',
        {
          status: isAbort ? 504 : 0,
          code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
          apiKey: this.apiKey,
        }
      );
    } finally {
      clearTimeout(timer);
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
   * Erişilebilir Gemini modellerini listeler ('models/' öneki temizlenmiş biçimde).
   */
  async listModels({ timeoutMs = 12000 } = {}) {
    const url = `${this.baseUrl}/models?pageSize=100`;
    const response = await this._fetchWithTimeout(url, { method: 'GET' }, timeoutMs);
    if (!response.ok) {
      throw await this._readErrorResponse(response);
    }
    const data = await response.json();
    const list = Array.isArray(data?.models) ? data.models : [];
    return list
      .map((m) => String(m?.name || '').replace(/^models\//, '').trim())
      .filter(Boolean);
  }

  /**
   * Tek seferlik (non-streaming) metin yanıtı üretir.
   */
  async generate(request) {
    const model = String(request.model || 'gemini-3.8-flash').replace(/^models\//, '');
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
    const timeoutMs = Number(request.timeoutMs ?? this.defaultTimeoutMs);
    const body = this._buildRequestBody(request);

    const response = await this._fetchWithTimeout(
      url,
      { method: 'POST', body: JSON.stringify(body) },
      timeoutMs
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
  }

  /**
   * SSE akışlı (streamGenerateContent?alt=sse) metin yanıtı üretir.
   */
  async stream(request, onChunk = null) {
    const model = String(request.model || 'gemini-3.8-flash').replace(/^models\//, '');
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const timeoutMs = Number(request.timeoutMs ?? this.defaultTimeoutMs);
    const body = this._buildRequestBody(request);

    const response = await this._fetchWithTimeout(
      url,
      { method: 'POST', body: JSON.stringify(body) },
      timeoutMs
    );
    if (!response.ok) {
      throw await this._readErrorResponse(response);
    }

    let accumulated = '';
    let blocked = false;
    let blockReason = null;
    let finishReason = null;
    let usage = null;
    const toolCalls = [];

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
      }
      if (ext.finishReason) finishReason = ext.finishReason;
      if (ext.usage) usage = ext.usage;
      if (ext.toolCalls.length > 0) toolCalls.push(...ext.toolCalls);
      if (ext.text) {
        accumulated += ext.text;
        if (typeof onChunk === 'function') {
          await onChunk(ext.text, accumulated);
        }
      }
    };

    // Akış gövdesi varsa satır satır SSE oku; mock/basit yanıtlarda text() yedeği kullan
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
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

      // Kalan son tamponu işle
      if (buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) {
          if (line.startsWith('data:')) {
            await processEventData(line.slice(5));
          }
        }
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

    const response = await this._fetchWithTimeout(
      url,
      { method: 'POST', body: JSON.stringify(body) },
      timeoutMs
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
  }
}

module.exports = {
  GeminiProvider,
  GEMINI_SAFETY_SETTINGS,
  parseRetryAfterMs,
  toGeminiContents,
  extractGeminiPayload,
  buildSafeProviderError,
};
