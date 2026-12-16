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

// ================================================================ ADIM 3: YZ FİLTRE DAYANIKLILIĞI
const { AiGate } = require('../src/utils/aiGate');
const pf = require('../src/utils/profanityFilter');

test('A3-1. YZ filtre: aynı metin ikinci kez AI ya gitmez (önbellek) ve gereksiz çağrılar elenir', async () => {
  pf._resetAiStateForTests();
  let calls = 0;
  const gate = new AiGate({ name: 'TEST_PF', maxConcurrent: 2, maxQueue: 30, cacheTtlMs: 60000 });
  const fakeFetch = async () => {
    calls += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({ choices: [{ message: { content: '{"violation":false}' } }] }),
    };
  };
  let now = 10_000_000;
  const r1 = await pf.detectWithAI('Bu normal bir cümledir', 'u1', { apiKey: 'k', gate, fetchImpl: fakeFetch, nowFn: () => now });
  assert.equal(r1, null);
  assert.equal(calls, 1);

  now += 5000;
  const r2 = await pf.detectWithAI('  bu  NORMAL  bir   cümledir ', 'u2', { apiKey: 'k', gate, fetchImpl: fakeFetch, nowFn: () => now });
  assert.equal(r2, null);
  assert.equal(calls, 1, 'Aynı metin önbellekten dönmeli');

  // Gereksiz çağrılar elenmeli: çok kısa, yalnız emoji/noktalama, yalnız bağlantı, bot
  await pf.detectWithAI('ab', 'u3', { apiKey: 'k', gate, fetchImpl: fakeFetch, nowFn: () => now });
  await pf.detectWithAI('🎮🔥 1234 !!!', 'u4', { apiKey: 'k', gate, fetchImpl: fakeFetch, nowFn: () => now });
  await pf.detectWithAI('https://example.com/sayfa', 'u5', { apiKey: 'k', gate, fetchImpl: fakeFetch, nowFn: () => now });
  await pf.detectWithAI('bot mesajı', 'u6', { apiKey: 'k', gate, fetchImpl: fakeFetch, nowFn: () => now, isBot: true });
  assert.equal(calls, 1);
});

test('A3-2. YZ filtre: kuyruk doluyken çağrı atlanır, hata fırlatıldığında null döner ve yerel filtre çalışır', async () => {
  pf._resetAiStateForTests();
  // Not: aiGate maxQueue || 50 olduğundan en küçük pozitif kuyruk sınırı 1'dir
  const smallGate = new AiGate({ name: 'TEST_FULL', maxConcurrent: 1, maxQueue: 1, cacheTtlMs: 60000 });
  let release;
  const blocker = new Promise((res) => { release = res; });
  // 1. istek aktif slotu, 2. istek 1 kişilik kuyruğu doldurur
  const pending1 = smallGate.run('lock1', () => blocker);
  const pending2 = smallGate.run('lock2', () => 'ikinci');

  let aiCalled = false;
  const fakeFetch = async () => {
    aiCalled = true;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"violation":false}' } }] }) };
  };

  // Kuyruk doluyken yapay zeka çağrısı atlanır (null) ama yerel filtre hâlâ küfrü yakalar
  const skipped = await pf.analyzeMessage('bu mesaj atlanacak', 'u1', { apiKey: 'k', gate: smallGate, fetchImpl: fakeFetch });
  assert.equal(skipped, null);
  assert.equal(aiCalled, false);
  assert.equal(smallGate.skipped, 1);

  const localCaught = await pf.analyzeMessage('orospu cocugu', 'u2', { apiKey: 'k', gate: smallGate, fetchImpl: fakeFetch });
  assert.ok(localCaught && localCaught.flagged);
  assert.equal(localCaught.method, 'Yerel Akıllı Filtre');

  release('ok');
  await Promise.all([pending1, pending2]);

  // Hata fırlatan çağrı null döner ve çökmez
  const errGate = new AiGate({ name: 'TEST_ERR', maxConcurrent: 2, maxQueue: 10 });
  const throwingFetch = async () => {
    throw new Error('bağlantı koptu');
  };
  const errRes = await pf.detectWithAI('hatalı mesaj testi', 'u3', { apiKey: 'k', gate: errGate, fetchImpl: throwingFetch });
  assert.equal(errRes, null);
  assert.equal(errGate.errors['diğer'], 1);
});

test('A3-3. YZ filtre: 429 Retry-After başlığı ile bekleme (min 30, max 300 sn) ve beklemede sıfır AI çağrısı', async () => {
  pf._resetAiStateForTests();
  let now = 20_000_000;
  let calls = 0;
  const gate = new AiGate({ name: 'TEST_429', maxConcurrent: 2, maxQueue: 10, cacheTtlMs: 60000 });
  const rateFetch = async () => {
    calls += 1;
    return {
      ok: false,
      status: 429,
      headers: { get: (h) => (h.toLowerCase() === 'retry-after' ? '90' : null) },
    };
  };

  const r1 = await pf.detectWithAI('birinci mesaj 429', 'u1', { apiKey: 'k', gate, fetchImpl: rateFetch, nowFn: () => now });
  assert.equal(r1, null);
  assert.equal(calls, 1);

  // 89 sn sonra hâlâ beklemede -> AI çağrısı yapılmaz
  now += 89 * 1000;
  await pf.detectWithAI('ikinci mesaj beklemede', 'u2', { apiKey: 'k', gate, fetchImpl: rateFetch, nowFn: () => now });
  assert.equal(calls, 1);

  // 91 sn sonra bekleme biter -> tekrar deneyebilir
  now += 2 * 1000;
  await pf.detectWithAI('üçüncü mesaj bekleme sonrası', 'u3', { apiKey: 'k', gate, fetchImpl: rateFetch, nowFn: () => now });
  assert.equal(calls, 2);
});
