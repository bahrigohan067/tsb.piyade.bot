/**
 * Sağlayıcı fabrikası: ortam ve yapılandırmaya göre aktif LlmProvider örneğini oluşturur.
 * İleride başka bir sağlayıcı (OpenAI, Claude vb.) eklemek için yalnızca buraya yeni dal eklenir.
 */

const { LlmProvider } = require('./LlmProvider');
const { GeminiProvider } = require('./GeminiProvider');

function createProvider({ providerName = 'gemini', apiKey = '', timeoutMs = 45000, fetchImpl = null } = {}) {
  const name = String(providerName || 'gemini').trim().toLowerCase();
  if (name === 'gemini') {
    return new GeminiProvider({
      apiKey,
      timeoutMs,
      fetchImpl: fetchImpl || globalThis.fetch,
    });
  }
  throw new Error(`Desteklenmeyen yapay zeka sağlayıcısı: ${name}`);
}

module.exports = {
  LlmProvider,
  GeminiProvider,
  createProvider,
};
