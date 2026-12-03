/**
 * Sağlayıcıdan Bağımsız Yapay Zeka (LlmProvider) Temel Arayüzü
 *
 * Çağıran kod (aiManager) sağlayıcıya özel hiçbir alan bilmez;
 * ileride başka bir model sağlayıcısı eklenmek istendiğinde yalnızca
 * bu arayüzü uygulayan yeni bir sınıf eklemek yeterlidir.
 */

class LlmProvider {
  constructor(options = {}) {
    this.name = options.name || 'base';
  }

  /**
   * Tek seferlik (akışsız) metin üretir.
   * @param {object} request
   * @returns {Promise<{
   *   text: string,
   *   blocked: boolean,
   *   blockReason: string|null,
   *   finishReason: string|null,
   *   usage: { promptTokens: number, outputTokens: number, totalTokens: number } | null,
   *   toolCalls: Array<{ name: string, args: object }>,
   *   model: string
   * }>}
   */
  async generate(/* request */) {
    throw new Error('LlmProvider.generate() alt sınıfta uygulanmalıdır.');
  }

  /**
   * Akışlı (streaming) metin üretir; her parçada onChunk(deltaText, fullText) çağırır.
   * @param {object} request
   * @param {(delta: string, accumulated: string) => (void|Promise<void>)} onChunk
   */
  async stream(/* request, onChunk */) {
    throw new Error('LlmProvider.stream() alt sınıfta uygulanmalıdır.');
  }

  /**
   * Metin için yaklaşık token sayısı tahmini döndürür.
   * @param {string} text
   * @returns {number}
   */
  countTokens(text) {
    const str = String(text || '');
    if (!str) return 0;
    // Türkçe + İngilizce karma metinler için güvenli yaklaşık oran (~3.6 karakter / token)
    return Math.max(1, Math.ceil(str.length / 3.6));
  }

  /**
   * İsteğe bağlı görsel üretimi (desteklemeyen sağlayıcılarda null/hata döner).
   * @param {{ prompt: string, aspectRatio?: string, model?: string, timeoutMs?: number }} request
   */
  async generateImage(/* request */) {
    const err = new Error('Bu sağlayıcı görsel üretimini desteklemiyor.');
    err.code = 'UNSUPPORTED_IMAGE_GENERATION';
    throw err;
  }

  /**
   * Sağlayıcının erişilebilir model adlarını (veya includeMetadata:true ise üstverilerini) listeler.
   * @param {{ timeoutMs?: number, includeMetadata?: boolean }} [options]
   * @returns {Promise<Array<string | { name: string, supportedGenerationMethods?: string[], deprecated?: boolean, description?: string }>>}
   */
  async listModels(/* options */) {
    return [];
  }

  /**
   * Sağlıksız (devre kesicisi açık) bir model için 1 token'lık hafif sağlık yoklaması yapar.
   * @param {string} model
   * @param {{ timeoutMs?: number }} [options]
   */
  async probeModel(model, options = {}) {
    return this.generate({
      model,
      messages: [{ role: 'user', text: 'ok' }],
      maxOutputTokens: 1,
      timeoutMs: options.timeoutMs || 6000,
      thinkingMode: 'off',
    });
  }
}

module.exports = {
  LlmProvider,
};
