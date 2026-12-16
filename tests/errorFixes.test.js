/**
 * Hata Düzeltmeleri Test Paketi (tests/errorFixes.test.js)
 * Adım 2: Piyade AI model zinciri (Google'da olmayan model, 404 sonrası atlama, uyarı kuralları)
 * Gerçek Google/Discord/YouTube'a İSTEK ATILMAZ.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-errfix-test-'));
process.env.API_SECRET = 'test-secret';

const { ModelChainManager } = require('../src/ai/modelChain');
const { ResilientGenerator } = require('../src/ai/generate');
const { AI_ERROR_CLASSES, getErrorPolicy, classifyProviderError } = require('../src/ai/errors');

function makeLogger() {
  const l = { infos: [], warns: [] };
  l.info = (m) => l.infos.push(String(m));
  l.warn = (m) => l.warns.push(String(m));
  l.error = (m) => l.warns.push(String(m));
  return l;
}

function makeChain({ chatModel = 'gemini-2.5-flash', fallback = null, logger = makeLogger() } = {}) {
  const mc = new ModelChainManager({
    logger,
    getConfig: () => ({ CHAT_MODEL: chatModel, CHAT_MODEL_EXPLICIT: true, FALLBACK_MODEL: fallback, MODEL_CHAIN: [], PREVIEW_LAST: true }),
  });
  return { mc, logger };
}

// ================================================================ ADIM 2: MODEL ZİNCİRİ
test('A2-1. Google listesinde olmayan model zincirden çıkar, tek satır bilgi logu yazar, uyarı YOK', async () => {
  const { mc, logger } = makeChain({ chatModel: 'gemini-2.5-flash' });
  assert.ok(mc.getChain().includes('gemini-2.5-flash')); // keşiften önce yapılandırmadan gelir

  const provider = {
    listModels: async () => [
      { name: 'models/gemini-3.0-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.0-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ],
  };
  const res = await mc.discover(provider);
  assert.equal(res.ok, true);
  assert.deepEqual(mc.getChain(), ['gemini-3.0-flash', 'gemini-3.0-flash-lite']);
  assert.ok(logger.infos.some((l) => l.includes("Zincirden çıkarıldı (Google'da yok): gemini-2.5-flash")));
  assert.equal(logger.warns.length, 0);

  // Aynı durum tekrar keşfedilince log tekrarlanmaz
  await mc.discover(provider);
  assert.equal(logger.infos.filter((l) => l.includes("Google'da yok")).length, 1);
});

test('A2-2. 404 sonrası model zincirden atlanır (uyarısız) ve yaklaşık 6 saat sonra keşifte geri gelir', async () => {
  const { mc, logger } = makeChain({ chatModel: 'gemini-3.0-flash' });
  let now = 1_000_000;
  mc.now = () => now;
  const provider = {
    listModels: async () => [
      { name: 'models/gemini-3.0-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.0-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ],
  };
  await mc.discover(provider);
  assert.ok(mc.getChain().includes('gemini-3.0-flash'));

  mc.removeModel('gemini-3.0-flash', 'AUTH_OR_CONFIG_404');
  assert.equal(mc.getChain().includes('gemini-3.0-flash'), false);
  assert.equal(mc.getOrderedCandidates().includes('gemini-3.0-flash'), false);
  assert.equal(logger.warns.length, 0);

  // 1 saat sonra keşif: hâlâ dışarıda
  now += 60 * 60 * 1000;
  await mc.discover(provider);
  assert.equal(mc.getChain().includes('gemini-3.0-flash'), false);

  // 6 saat sonra keşif: yeniden denenir
  now += 5 * 60 * 60 * 1000;
  await mc.discover(provider);
  assert.ok(mc.getChain().includes('gemini-3.0-flash'));
});

test('A2-3. Uyarı politikası: 404 (model yok) uyarı çıkarmaz; 401/403 (anahtar) uyarı çıkarır', () => {
  const e404 = Object.assign(new Error('not found'), { status: 404 });
  const e401 = Object.assign(new Error('unauthorized'), { status: 401 });
  const e403 = Object.assign(new Error('forbidden'), { status: 403 });
  assert.equal(classifyProviderError(e404), AI_ERROR_CLASSES.AUTH_OR_CONFIG);
  assert.equal(getErrorPolicy(AI_ERROR_CLASSES.AUTH_OR_CONFIG, e404).needsDeveloperAlert, false);
  assert.equal(getErrorPolicy(AI_ERROR_CLASSES.AUTH_OR_CONFIG, e404).nextModelAction, 'drop_model_and_next');
  assert.equal(getErrorPolicy(AI_ERROR_CLASSES.AUTH_OR_CONFIG, e401).needsDeveloperAlert, true);
  assert.equal(getErrorPolicy(AI_ERROR_CLASSES.AUTH_OR_CONFIG, e403).needsDeveloperAlert, true);
});

test('A2-4. Zincir boşken üretim hatası AUTH_OR_CONFIG olur (uyarı tetiklenir); boş olmayan zincirde sınıf değişmez', async () => {
  const { mc } = makeChain({ chatModel: 'gemini-2.5-flash' });
  mc.removeModel('gemini-2.5-flash', 'AUTH_OR_CONFIG_404');
  assert.equal(mc.getChain().length, 0);

  const gen = new ResilientGenerator({ modelChain: mc, getConfig: () => ({}), sleepFn: async () => {} });
  await assert.rejects(
    () => gen.generate({ provider: {}, systemPrompt: 's', messages: [{ role: 'user', text: 'x' }], maxOutputTokens: 10 }),
    (err) => err.errorClass === AI_ERROR_CLASSES.AUTH_OR_CONFIG && err.code === 'NO_MODEL_AVAILABLE'
  );
});

test('A2-5. Kaynak kodda sabit gemini-2.5 varsayılanı kalmadı', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.js')) files.push(p);
    }
  };
  walk(path.join(root, 'src'));
  files.push(path.join(root, 'config.js'));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8').split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//'));
    assert.ok(!src.join('\n').includes('gemini-2.5'), `${f} içinde sabit gemini-2.5 var`);
  }
});
