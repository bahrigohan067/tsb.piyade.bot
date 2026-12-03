/**
 * Sağlayıcı fabrikası: ortam ve yapılandırmaya göre aktif LlmProvider örneğini oluşturur.
 * İleride başka bir sağlayıcı (OpenAI, Claude vb.) eklemek için yalnızca buraya yeni dal eklenir.
 */

const { LlmProvider } = require('./LlmProvider');
const { GeminiProvider } = require('./GeminiProvider');

function createProvider({
  providerName = 'gemini',
  apiKey = '',
  timeoutMs = 60000,
  thinkingMode = 'off',
  fetchImpl = null,
  setTimeoutFn = null,
  clearTimeoutFn = null,
} = {}) {
  const name = String(providerName || 'gemini').trim().toLowerCase();
  if (name === 'gemini') {
    return new GeminiProvider({
      apiKey,
      timeoutMs,
      thinkingMode,
      fetchImpl: fetchImpl || globalThis.fetch,
      ...(setTimeoutFn ? { setTimeoutFn } : {}),
      ...(clearTimeoutFn ? { clearTimeoutFn } : {}),
    });
  }
  throw new Error(`Desteklenmeyen yapay zeka sağlayıcısı: ${name}`);
}

module.exports = {
  LlmProvider,
  GeminiProvider,
  createProvider,
};
