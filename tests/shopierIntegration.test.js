/**
 * Shopier Sipariş Bildirimi Kapsamlı Test Paketi (tests/shopierIntegration.test.js)
 *
 * Gerçek Shopier veya gerçek Discord'a HİÇBİR istek atılmaz:
 * - Yerel sahte Shopier HTTP sunucusu (127.0.0.1:0)
 * - Sahte Discord sunucu/kanal/mesaj/rol/emoji/etkileşim ortamı
 * - Sahte saat (nowFn) ve izole geçici veritabanı
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection, PermissionFlagsBits } = require('discord.js');

// İzole geçici veri dizini (üretim database.json'a dokunulmaz)
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-shopier-test-'));
process.env.DATA_DIR = tempRoot;
process.env.API_SECRET = 'test-api-secret-only-for-api-routes';

const rootConfig = require('../config');
const integrationsConfig = require('../config/integrations.config');
const database = require('../src/utils/database');
const { createApp } = require('../src/api/server');
const { ShopierClient, ShopierAuthError } = require('../src/integrations/shopier/client');
const { listRecentOrders } = require('../src/integrations/shopier/orders');
const {
  verifyShopierSignature,
  computeShopierSignature,
  ensureWebhookSubscriptions,
} = require('../src/integrations/shopier/webhook');
const { ShopierEmojiResolver } = require('../src/integrations/shopier/emoji');
const {
  sanitizeShopierUserText,
  formatShopierMoney,
  formatCustomerPrivacyName,
  buildOrderNotificationPayload,
} = require('../src/integrations/shopier/format');
const { createShopierService } = require('../src/integrations/shopier');
const entegrasyonCmd = require('../src/commands/entegrasyon');

const SECRET_TOKEN = 'shp_live_TEST_SUPER_SECRET_TOKEN_99999';
const SECRET_WH_ORDER = 'whsec_order_secret_AABBCCDD11223344';
const SECRET_WH_REFUND = 'whsec_refund_secret_EEFF001122334455';

// Test sonrası geçici klasörü temizle
test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
});

// ============================================================================
// YARDIMCI: İZOLE BELLEK/DİSK VERİTABANI VE SAHTE DİSCORD ORTAMI
// ============================================================================

function createInMemoryDb() {
  let state = {
    initializedAt: null,
    lastPollAt: null,
    lastPollOk: null,
    lastError: null,
    webhook: {
      id: null,
      url: null,
      secret: null,
      createdAt: null,
      lastEventAt: null,
      subscriptions: {},
      seenWebhookIds: {},
    },
    orders: {},
    queue: [],
  };
  return {
    getShopierState: () => state,
    setShopierState: (next) => {
      state = next;
    },
    dumpJson: () => JSON.stringify(state),
    cloneForRestart() {
      const snap = JSON.parse(JSON.stringify(state));
      const nextDb = createInMemoryDb();
      nextDb.setShopierState(snap);
      return nextDb;
    },
  };
}

function makeSampleOrder(overrides = {}) {
  const base = {
    id: 'ORD-5001',
    status: 'unfulfilled',
    paymentStatus: 'paid',
    installments: false,
    dateCreated: '2026-12-11T19:00:00+0000',
    currency: 'TRY',
    paymentMethod: 'creditCard',
    totals: {
      subtotal: '1250.00',
      shipping: '50.00',
      discount: '50.00',
      total: '1250.00',
    },
    discounts: [{ id: 'DISC10', method: 'discountCode' }],
    shippingInfo: {
      firstName: 'Ahmet',
      lastName: 'Yılmaz',
      nationalId: '12345678901',
      email: 'ahmet.gizli@example.com',
      phone: '+905551112233',
      address: 'Çok Gizli Mahalle No: 42 Daire: 7',
      district: 'Kadıköy',
      city: 'İstanbul',
      country: 'TR',
    },
    billingInfo: {
      firstName: 'Ahmet',
      lastName: 'Yılmaz',
      nationalId: '12345678901',
      taxNumber: '9876543210',
      email: 'ahmet.fatura@example.com',
      phone: '+905559998877',
      address: 'Fatura Adresi Gizli Cadde 99',
    },
    note: 'Discord adım: ahmet_tsb',
    lineItems: [
      {
        productId: 'P1',
        title: 'Piyade VIP Paketi',
        type: 'digital',
        selection: [{ id: 's1', variationTitle: 'Süre', title: '1 Aylık' }],
        options: [{ id: 'o1', title: 'Öncelikli Teslimat' }],
        quantity: 2,
        price: '625.00',
        total: '1250.00',
      },
    ],
    refunds: [],
  };
  return {
    ...base,
    ...overrides,
    totals: { ...base.totals, ...(overrides.totals || {}) },
    shippingInfo: { ...base.shippingInfo, ...(overrides.shippingInfo || {}) },
    billingInfo: { ...base.billingInfo, ...(overrides.billingInfo || {}) },
  };
}

function createMockGuild({
  orderChannelId = integrationsConfig.SHOPIER.CHANNEL_ID,
  alertChannelId = integrationsConfig.SHOPIER.ALERT_CHANNEL_ID,
  emojis = [{ id: '9988776655', name: '808643flyingmoney', animated: false }],
  missingChannelPerms = [],
  unmentionableRoleIds = [],
  botHasMentionEveryone = true,
  sendErrorQueue = [],
} = {}) {
  let msgSeq = 1;
  const messagesByChannel = new Map();

  function makeChannel(id) {
    const sent = [];
    const msgStore = new Map();
    messagesByChannel.set(id, sent);

    const ch = {
      id,
      sent,
      msgStore,
      permissionsFor: () => ({
        has: (flag) => {
          if (flag === PermissionFlagsBits.MentionEveryone) return botHasMentionEveryone;
          return !missingChannelPerms.includes(flag);
        },
      }),
      messages: {
        fetch: async (mid) => msgStore.get(String(mid)) || null,
      },
      send: async (payload) => {
        if (id === orderChannelId && sendErrorQueue.length > 0) {
          const errSpec = sendErrorQueue.shift();
          if (errSpec) {
            const err = new Error(errSpec.message || 'Mock Discord Error');
            if (errSpec.code !== undefined) err.code = errSpec.code;
            if (errSpec.status !== undefined) err.status = errSpec.status;
            if (errSpec.retryAfter !== undefined) err.retryAfter = errSpec.retryAfter;
            throw err;
          }
        }
        const mid = `msg_${id}_${msgSeq++}`;
        const msgObj = {
          id: mid,
          channelId: id,
          content: payload.content || '',
          embeds: payload.embeds || [],
          components: payload.components || [],
          allowedMentions: payload.allowedMentions || null,
          edits: [],
          replies: [],
          edit: async (patch) => {
            msgObj.edits.push(patch);
            if (patch.content !== undefined) msgObj.content = patch.content;
            if (patch.embeds !== undefined) msgObj.embeds = patch.embeds;
            if (patch.components !== undefined) msgObj.components = patch.components;
            return msgObj;
          },
          reply: async (replyPayload) => {
            const rMid = `reply_${id}_${msgSeq++}`;
            const rObj = { id: rMid, ...replyPayload };
            msgObj.replies.push(rObj);
            sent.push({ ...replyPayload, _isReplyTo: mid, id: rMid });
            return rObj;
          },
        };
        msgStore.set(mid, msgObj);
        sent.push(msgObj);
        return msgObj;
      },
    };
    return ch;
  }

  const channelsCache = new Collection();
  const orderCh = makeChannel(orderChannelId);
  const alertCh = alertChannelId === orderChannelId ? orderCh : makeChannel(alertChannelId);
  channelsCache.set(orderChannelId, orderCh);
  channelsCache.set(alertChannelId, alertCh);

  const rolesCache = new Collection();
  for (const rId of integrationsConfig.SHOPIER.PING_ROLE_IDS) {
    rolesCache.set(rId, {
      id: rId,
      name: `Rol-${rId.slice(-4)}`,
      mentionable: !unmentionableRoleIds.includes(rId),
    });
  }
  rolesCache.set(rootConfig.ROLES.DEVELOPER, {
    id: rootConfig.ROLES.DEVELOPER,
    name: 'Developer',
    mentionable: !unmentionableRoleIds.includes(rootConfig.ROLES.DEVELOPER),
  });

  const emojisCache = new Collection();
  for (const e of emojis) {
    emojisCache.set(e.id, e);
  }

  const membersCache = new Collection();
  const botMember = {
    id: 'BOT_999',
    displayName: 'Piyade Bot',
    permissions: {
      has: (flag) => {
        if (flag === PermissionFlagsBits.MentionEveryone) return botHasMentionEveryone;
        return !missingChannelPerms.includes(flag);
      },
    },
  };
  membersCache.set(botMember.id, botMember);

  const guild = {
    id: rootConfig.GUILD_ID,
    channels: {
      cache: channelsCache,
      fetch: async (id) => channelsCache.get(String(id)) || null,
    },
    roles: {
      cache: rolesCache,
      fetch: async (id) => rolesCache.get(String(id)) || null,
    },
    emojis: {
      cache: emojisCache,
      fetch: async () => emojisCache,
    },
    members: {
      me: botMember,
      cache: membersCache,
      fetch: async (id) => membersCache.get(String(id)) || null,
    },
  };

  return { guild, orderCh, alertCh, rolesCache, membersCache };
}

function createMockLogger() {
  const logs = [];
  return {
    logs,
    info: (...args) => logs.push(args.map(String).join(' ')),
    warn: (...args) => logs.push(args.map(String).join(' ')),
    error: (...args) => logs.push(args.map(String).join(' ')),
    allText: () => logs.join('\n'),
  };
}

/**
 * Sahte Shopier HTTP API sunucusu (127.0.0.1:0).
 * Tüm test senaryoları (sayfalama, 429, 5xx, 401, webhook CRUD) bu yerel sunucuda döner.
 */
async function startMockShopierServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let jsonBody = null;
      try {
        jsonBody = rawBody ? JSON.parse(rawBody) : null;
      } catch {}
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const rec = {
        method: req.method,
        path: urlObj.pathname,
        query: Object.fromEntries(urlObj.searchParams.entries()),
        headers: req.headers,
        body: jsonBody,
      };
      requests.push(rec);
      handler(rec, res);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function createButtonInteraction({ customId, userId, displayName, roleIds = [], message }) {
  const rolesCache = new Collection(roleIds.map((r) => [String(r), { id: String(r) }]));
  const result = { replied: null, updated: null };
  return {
    customId,
    user: { id: String(userId), username: displayName, globalName: displayName },
    member: { id: String(userId), displayName, roles: { cache: rolesCache } },
    message,
    reply: async (payload) => {
      result.replied = payload;
      return payload;
    },
    update: async (payload) => {
      result.updated = payload;
      if (message) {
        if (payload.embeds) message.embeds = payload.embeds;
        if (payload.components) message.components = payload.components;
      }
      return payload;
    },
    _result: result,
  };
}

// ============================================================================
// 1. İMZA DOĞRULAMA (HEX, BASE64, HAM GÖVDE, SABİT-ZAMANLI)
// ============================================================================

test('1. Shopier HMAC-SHA256 imza doğrulama (hex, base64, eksik, geçersiz, kurcalanmış gövde)', () => {
  const rawBody = Buffer.from('{"id":"ORD-1","totals":{"total":"100.00"}}', 'utf8');
  const hexSig = computeShopierSignature(rawBody, SECRET_WH_ORDER, 'hex');
  const b64Sig = computeShopierSignature(rawBody, SECRET_WH_ORDER, 'base64');

  assert.equal(verifyShopierSignature({ rawBody, signatureHeader: hexSig, secrets: [SECRET_WH_ORDER] }).ok, true);
  assert.equal(verifyShopierSignature({ rawBody, signatureHeader: `sha256=${hexSig}`, secrets: [SECRET_WH_ORDER] }).ok, true);
  assert.equal(verifyShopierSignature({ rawBody, signatureHeader: b64Sig, secrets: [SECRET_WH_ORDER] }).ok, true);

  // Eksik / bozuk / yanlış sır / ham gövde 1 bayt değişmiş
  assert.equal(verifyShopierSignature({ rawBody, signatureHeader: '', secrets: [SECRET_WH_ORDER] }).ok, false);
  assert.equal(verifyShopierSignature({ rawBody, signatureHeader: 'not-a-valid-sig', secrets: [SECRET_WH_ORDER] }).ok, false);
  assert.equal(verifyShopierSignature({ rawBody, signatureHeader: hexSig, secrets: ['yanlis-sir'] }).ok, false);
  const tampered = Buffer.from('{"id":"ORD-1","totals":{"total":"999.00"}}', 'utf8');
  assert.equal(verifyShopierSignature({ rawBody: tampered, signatureHeader: hexSig, secrets: [SECRET_WH_ORDER] }).ok, false);
});

// ============================================================================
// 2 & 3 & 4. WEBHOOK ROTASI GÜVENLİĞİ, ORDER.CREATED, PAYLOAD YEDEĞİ VE İDEMPOTENSİ
// ============================================================================

test('2-4. Webhook Express yolu (/api dışı, Bearer yok, imza şart, boyut/hız sınırı, API yeniden çekme, payload yedeği, idempotensi)', async () => {
  let apiMode = 'ok';
  const apiOrder = makeSampleOrder({ id: 'ORD-WH-1', note: 'API yetkili notu' });

  const mockShopier = await startMockShopierServer((req, res) => {
    if (req.path === '/v1/orders/ORD-WH-1') {
      if (apiMode === 'error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Geçici API hatası' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(apiOrder));
    }
    if (req.path === '/v1/orders/ORD-WH-FALLBACK') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: 'Servis geçici kapalı' }));
    }
    res.writeHead(404);
    res.end();
  });

  const db = createInMemoryDb();
  const { guild, orderCh } = createMockGuild();
  const logger = createMockLogger();
  const svc = createShopierService({
    config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl, WEBHOOK_RATE_LIMIT_PER_MIN: 5 },
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN, SHOPIER_WEBHOOK_SECRET: SECRET_WH_ORDER },
    db,
    sleepImpl: async () => {},
    logger,
  });
  svc._guild = guild;
  svc.notifier.setGuild(guild);
  await svc.emojiResolver.resolve(guild);

  const app = createApp(null, { shopierService: svc, shopierConfig: svc.config });
  const appServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const appBase = `http://127.0.0.1:${appServer.address().port}`;

  try {
    // 2a. Bearer API_SECRET göndermeden imza eksik -> 401 ve hiçbir bildirim yok
    const noSigRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Shopier-Event': 'order.created' },
      body: JSON.stringify({ id: 'ORD-WH-1' }),
    });
    assert.equal(noSigRes.status, 401);
    assert.equal(orderCh.sent.length, 0);

    // 2b. Yanlış imza -> 401
    const badSigRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Shopier-Event': 'order.created',
        'Shopier-Signature': '0'.repeat(64),
      },
      body: JSON.stringify({ id: 'ORD-WH-1' }),
    });
    assert.equal(badSigRes.status, 401);

    // 2c. 256 KB üstü gövde -> 413
    const hugeBody = JSON.stringify({ pad: 'A'.repeat(270 * 1024) });
    const bigRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Shopier-Event': 'order.created',
        'Shopier-Signature': computeShopierSignature(hugeBody, SECRET_WH_ORDER),
      },
      body: hugeBody,
    });
    assert.equal(bigRes.status, 413);

    // 3a. Geçerli order.created (Bearer OLMADAN) -> hemen 200 + API'den tekrar çekip 1 bildirim atar
    const raw1 = JSON.stringify({ id: 'ORD-WH-1', totals: { total: '1.00' }, note: 'Sahte payload' });
    const sig1 = computeShopierSignature(raw1, SECRET_WH_ORDER, 'hex');
    const okRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Shopier-Event': 'order.created',
        'Shopier-Webhook-Id': 'wh_evt_100',
        'Shopier-Signature': sig1,
      },
      body: raw1,
    });
    assert.equal(okRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(orderCh.sent.length, 1);
    // API'den gelen yetkili tutar (1.250,00 ₺) ve not kullanılmış olmalı!
    const embedJson1 = orderCh.sent[0].embeds[0].toJSON();
    assert.match(embedJson1.description, /1\.250,00 ₺/);
    assert.equal(db.getShopierState().orders['ORD-WH-1'].fromPayload, false);

    // 4a. Aynı Shopier-Webhook-Id tekrar gelirse -> 200 duplicate ve ikinci mesaj YOK!
    const dupRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Shopier-Event': 'order.created',
        'Shopier-Webhook-Id': 'wh_evt_100',
        'Shopier-Signature': sig1,
      },
      body: raw1,
    });
    assert.equal(dupRes.status, 200);
    const dupJson = await dupRes.json();
    assert.equal(dupJson.duplicate, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(orderCh.sent.length, 1);

    // 2d. Hız sınırı aşılınca -> 429 (testte limit=5 ayarladık; 6. istek 429 dönmeli)
    const rlRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(rlRes.status, 429);

    // 3b. API geçici hata verdiğinde webhook payload yedeğiyle devam et ve fromPayload=true işaretle
    app.shopierWebhookRouter.resetRateLimiter();
    const fallbackOrder = makeSampleOrder({ id: 'ORD-WH-FALLBACK', totals: { total: '300.00', subtotal: '300.00', shipping: '0', discount: '0' } });
    const rawFb = JSON.stringify(fallbackOrder);
    const fbRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Shopier-Event': 'order.created',
        'Shopier-Webhook-Id': 'wh_evt_200',
        'Shopier-Signature': computeShopierSignature(rawFb, SECRET_WH_ORDER, 'base64'),
      },
      body: rawFb,
    });
    assert.equal(fbRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(orderCh.sent.length, 2);
    assert.equal(db.getShopierState().orders['ORD-WH-FALLBACK'].fromPayload, true);

    // 3c. Bilinmeyen olay sessizce 200
    const rawUnknown = JSON.stringify({ id: 'PROD-1' });
    const unkRes = await globalThis.fetch(`${appBase}/webhooks/shopier`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Shopier-Event': 'product.updated',
        'Shopier-Webhook-Id': 'wh_evt_300',
        'Shopier-Signature': computeShopierSignature(rawUnknown, SECRET_WH_ORDER),
      },
      body: rawUnknown,
    });
    assert.equal(unkRes.status, 200);
    assert.equal((await unkRes.json()).ignored, true);
    assert.equal(orderCh.sent.length, 2);
  } finally {
    svc.shutdown();
    await new Promise((r) => appServer.close(r));
    await mockShopier.close();
  }
});

// ============================================================================
// 5 & 6. İLK KURULUM TABANI, YENİDEN BAŞLATMA SONRASI KAÇAN SİPARİŞ VE WEBHOOK+YOKLAMA DEDUPE
// ============================================================================

test('5-6. İlk kurulum sessiz taban (son 2 dk bildirilir), yeniden başlatma sonrası kaçan siparişler ve webhook+yoklama tek mesaj', async () => {
  let fakeNow = Date.parse('2026-12-11T20:00:00Z');
  let serverOrders = [
    // 1 saat önceki eski sipariş -> sessiz baseline olmalı
    makeSampleOrder({ id: 'ORD-OLD-1', dateCreated: '2026-12-11T19:00:00+0000' }),
    // 60 sn önceki taze sipariş -> ilk kurulumda BİLDİRİLMELİ!
    makeSampleOrder({ id: 'ORD-FRESH-1', dateCreated: '2026-12-11T19:59:00+0000' }),
  ];

  const mockShopier = await startMockShopierServer((req, res) => {
    if (req.path === '/v1/orders') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Shopier-Pagination-Page': '1',
        'Shopier-Pagination-Limit': '50',
        'Shopier-Pagination-Total-Pages': '1',
        'Shopier-Pagination-Total-Items': String(serverOrders.length),
      });
      return res.end(JSON.stringify(serverOrders));
    }
    if (req.path.startsWith('/v1/orders/')) {
      const id = req.path.split('/').pop();
      const found = serverOrders.find((o) => o.id === id);
      if (found) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(found));
      }
    }
    res.writeHead(404);
    res.end();
  });

  const db1 = createInMemoryDb();
  const { guild, orderCh } = createMockGuild();
  const logger = createMockLogger();

  const svc1 = createShopierService({
    config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
    db: db1,
    nowFn: () => fakeNow,
    sleepImpl: async () => {},
    logger,
  });
  svc1._guild = guild;
  svc1.notifier.setGuild(guild);

  try {
    // İlk yoklama (ilk kurulum)
    const firstRes = await svc1.poller.pollOnce({ manual: true });
    assert.equal(firstRes.firstRun, true);
    assert.equal(firstRes.baselined, 1);
    assert.equal(firstRes.newOrders, 1);
    assert.equal(orderCh.sent.length, 1);
    assert.equal(db1.getShopierState().orders['ORD-OLD-1'].notifiedKind, 'baseline');
    assert.equal(db1.getShopierState().orders['ORD-OLD-1'].messageId, null);
    assert.ok(db1.getShopierState().orders['ORD-FRESH-1'].messageId);

    // Webhook + Yoklama aynı sipariş (ORD-BOTH-1) için eşzamanlı gelse bile TEK mesaj!
    const bothOrder = makeSampleOrder({ id: 'ORD-BOTH-1', dateCreated: '2026-12-11T20:01:00+0000' });
    serverOrders.push(bothOrder);
    fakeNow += 60 * 1000;
    await Promise.all([
      svc1.handleIncomingWebhookEvent({ event: 'order.created', webhookId: 'wh_both', payload: bothOrder }),
      svc1.poller.pollOnce({ manual: true }),
    ]);
    assert.equal(orderCh.sent.length, 2);

    // Bot kapandı (yeniden başlatma simülasyonu): kapalıyken 10 dk önce yeni sipariş düştü!
    svc1.shutdown();
    const dbAfterRestart = db1.cloneForRestart();
    fakeNow += 10 * 60 * 1000;
    serverOrders.push(makeSampleOrder({ id: 'ORD-MISSED-DOWNTIME', dateCreated: '2026-12-11T20:05:00+0000' }));

    const svc2 = createShopierService({
      config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
      envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
      db: dbAfterRestart,
      nowFn: () => fakeNow,
      sleepImpl: async () => {},
      logger,
    });
    svc2._guild = guild;
    svc2.notifier.setGuild(guild);
    const secondRes = await svc2.poller.pollOnce({ manual: true });
    assert.equal(secondRes.firstRun, false);
    assert.equal(secondRes.newOrders, 1);
    assert.equal(orderCh.sent.length, 3);
    assert.ok(dbAfterRestart.getShopierState().orders['ORD-MISSED-DOWNTIME'].messageId);
    svc2.shutdown();
  } finally {
    await mockShopier.close();
  }
});

// ============================================================================
// 7 & 8. SAYFALAMA (50+ SİPARİŞ) VE 429 / 5xx / 401 GERİ ÇEKİLME
// ============================================================================

test('7. Sayfalama (120 sipariş, 3 sayfa birleştirme ve tekilleştirme)', async () => {
  const all120 = Array.from({ length: 120 }, (_, i) =>
    makeSampleOrder({
      id: `ORD-P-${String(i + 1).padStart(3, '0')}`,
      dateCreated: new Date(Date.parse('2026-12-11T10:00:00Z') + i * 60_000).toISOString(),
    })
  );

  const mockShopier = await startMockShopierServer((req, res) => {
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 50);
    const slice = all120.slice((page - 1) * limit, page * limit);
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Shopier-Pagination-Page': String(page),
      'Shopier-Pagination-Limit': String(limit),
      'Shopier-Pagination-Total-Pages': '3',
      'Shopier-Pagination-Total-Items': '120',
    });
    res.end(JSON.stringify(slice));
  });

  try {
    const client = new ShopierClient({
      token: SECRET_TOKEN,
      apiBase: mockShopier.baseUrl,
      sleepImpl: async () => {},
    });
    const res = await listRecentOrders(client, {
      lookbackHours: 48,
      maxPages: 5,
      pageLimit: 50,
      nowMs: Date.parse('2026-12-11T20:00:00Z'),
    });
    assert.equal(res.pagesFetched, 3);
    assert.equal(res.orders.length, 120);
    assert.equal(res.orders[0].id, 'ORD-P-001');
    assert.equal(res.orders[119].id, 'ORD-P-120');
  } finally {
    await mockShopier.close();
  }
});

test('8. HTTP 429 (Retry-After), 5xx üstel geri çekilme ve 401 AuthError (5 dk seyreltme)', async () => {
  let attempt429 = 0;
  let attempt500 = 0;
  const sleeps = [];

  const mockShopier = await startMockShopierServer((req, res) => {
    if (req.path === '/v1/orders/RATE-TEST') {
      attempt429 += 1;
      if (attempt429 === 1) {
        res.writeHead(429, { 'Retry-After': '2' });
        return res.end('Too Many Requests');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(makeSampleOrder({ id: 'RATE-TEST' })));
    }
    if (req.path === '/v1/orders/ERR500-TEST') {
      attempt500 += 1;
      if (attempt500 <= 2) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message: 'Bad Gateway' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(makeSampleOrder({ id: 'ERR500-TEST' })));
    }
    if (req.path === '/v1/orders') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: 'Unauthorized' }));
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const client = new ShopierClient({
      token: SECRET_TOKEN,
      apiBase: mockShopier.baseUrl,
      maxRetries: 3,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
    });

    // 429 -> Retry-After 2 sn (2000 ms) bekleyip tekrar dener ve başarır
    const o1 = await client.getOrder('RATE-TEST');
    assert.equal(o1.id, 'RATE-TEST');
    assert.equal(attempt429, 2);
    assert.ok(sleeps.includes(2000));

    // 502 -> üstel geri çekilme ile 3. denemede başarır
    const o2 = await client.getOrder('ERR500-TEST');
    assert.equal(o2.id, 'ERR500-TEST');
    assert.equal(attempt500, 3);

    // 401 -> ShopierAuthError hemen fırlatır + Poller 5 dk geri çekilir
    await assert.rejects(() => client.listOrders(), (err) => err instanceof ShopierAuthError);

    let fakeNow = Date.parse('2026-12-11T20:00:00Z');
    const db = createInMemoryDb();
    const { guild, alertCh } = createMockGuild();
    const svc = createShopierService({
      config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
      envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
      db,
      nowFn: () => fakeNow,
      sleepImpl: async () => {},
      logger: createMockLogger(),
    });
    svc._guild = guild;
    svc.notifier.setGuild(guild);
    const p1 = await svc.poller.pollOnce({ manual: false });
    assert.equal(p1.ok, false);
    assert.equal(p1.isAuth, true);
    assert.equal(p1.backoffMs, 5 * 60 * 1000);
    // Watchdog 401'de hemen uyarı göndermiş olmalı
    assert.equal(alertCh.sent.length, 1);

    // 1 dk sonraki otomatik yoklama BACKOFF nedeniyle atlanır
    fakeNow += 60 * 1000;
    const p2 = await svc.poller.pollOnce({ manual: false });
    assert.equal(p2.skipped, true);
    assert.equal(p2.reason, 'BACKOFF');
    svc.shutdown();
  } finally {
    await mockShopier.close();
  }
});

// ============================================================================
// 9 & 10. ÖDEME DURUMU GÜNCELLEME (YENI PING YOK) VE İADE OLAYI
// ============================================================================

test('9-10. Ödeme unpaid->paid düzenleme (yeni ping yok + pingsiz onay yanıtı) ve refund.requested turuncu yanıt', async () => {
  let currentOrder = makeSampleOrder({ id: 'ORD-UPD-1', paymentStatus: 'unpaid', status: 'unfulfilled' });
  const mockShopier = await startMockShopierServer((req, res) => {
    if (req.path === '/v1/orders') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Shopier-Pagination-Total-Pages': '1' });
      return res.end(JSON.stringify([currentOrder]));
    }
    if (req.path === '/v1/orders/ORD-UPD-1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(currentOrder));
    }
    res.writeHead(404);
    res.end();
  });

  const db = createInMemoryDb();
  const { guild, orderCh } = createMockGuild();
  const svc = createShopierService({
    config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
    db,
    sleepImpl: async () => {},
    logger: createMockLogger(),
  });
  svc._guild = guild;
  svc.notifier.setGuild(guild);
  svc.state.markInitialized(Date.now() - 60_000);

  try {
    // 1) İlk bildirim (unpaid) -> yönetim sunucusu STORE_MODE ('everyone' varsayılan) ile etiketler
    await svc.poller.pollOnce({ manual: true });
    assert.equal(orderCh.sent.length, 1);
    const mainMsg = orderCh.sent[0];
    assert.deepEqual(mainMsg.allowedMentions, { parse: ['everyone'] });

    // 2) Ödeme paid oldu -> mesaj DÜZENLENİR (yeni ping yok) + pingsiz "✅ Ödeme alındı" yanıtı
    currentOrder = { ...currentOrder, paymentStatus: 'paid', status: 'fulfilled' };
    const updRes = await svc.poller.pollOnce({ manual: true });
    assert.equal(updRes.updates, 1);
    assert.equal(mainMsg.edits.length, 1);
    assert.deepEqual(mainMsg.edits[0].allowedMentions, { roles: [], users: [], parse: [] });
    assert.equal(mainMsg.replies.length, 1);
    assert.equal(mainMsg.replies[0].content, '✅ Ödeme alındı');
    assert.deepEqual(mainMsg.replies[0].allowedMentions.roles, []);

    // 3) İade olayı (refund.requested) -> orijinal mesaja turuncu yanıt + yönetim etiketi
    const refundPayload = {
      id: 'RF-77',
      orderId: 'ORD-UPD-1',
      type: 'full',
      status: 'pending',
      currency: 'TRY',
      total: '1250.00',
      note: 'Yanlış ürün seçilmiş @everyone',
    };
    await svc.handleIncomingWebhookEvent({ event: 'refund.requested', webhookId: 'wh_rf_1', payload: refundPayload });
    assert.equal(mainMsg.replies.length, 2);
    const rfReply = mainMsg.replies[1];
    assert.equal(rfReply.embeds[0].toJSON().color, integrationsConfig.SHOPIER.REFUND_COLOR);
    assert.deepEqual(rfReply.allowedMentions, { parse: ['everyone'], repliedUser: false });
    assert.ok(!JSON.stringify(rfReply.embeds[0].toJSON()).includes('@everyone'));

    // Aynı refundId tekrar gelirse çift bildirim YOK
    await svc.handleIncomingWebhookEvent({ event: 'refund.requested', webhookId: 'wh_rf_2', payload: refundPayload });
    assert.equal(mainMsg.replies.length, 2);
  } finally {
    svc.shutdown();
    await mockShopier.close();
  }
});

// ============================================================================
// 11, 12, 13, 14, 15. PİNG GÜVENLİĞİ, EMBED SINIRLARI, PARA BİÇİMİ, EMOJİ, KİŞİSEL VERİ AZLIĞI
// ============================================================================

test('11-15. Ping güvenliği, metin temizliği, embed sınırları, para biçimi, emoji ve PII azlığı', async () => {
  // 13. Para biçimi
  assert.equal(formatShopierMoney('1250', 'TRY'), '1.250,00 ₺');
  assert.equal(formatShopierMoney('49.9', 'USD'), '49,90 $');
  assert.equal(formatShopierMoney('100', 'EUR'), '100,00 €');
  assert.equal(formatShopierMoney('10', 'CHF'), '10,00 CHF');

  // 11. Tehlikeli not / ürün adı temizliği
  const dirty = 'Merhaba @everyone @here <@&1575999147834605588> <@12345> <#999> discord.gg/hile https://evil.com www.spam.org **kalın** __altı__ `kod`';
  const cleaned = sanitizeShopierUserText(dirty, 300);
  assert.ok(!cleaned.includes('@everyone'));
  assert.ok(!cleaned.includes('@here'));
  assert.ok(!cleaned.includes('<@&1575999147834605588>'));
  assert.ok(!cleaned.includes('<@12345>'));
  assert.ok(!cleaned.includes('discord.gg/'));
  assert.ok(!cleaned.includes('https://evil.com'));
  assert.ok(!cleaned.includes('www.spam.org'));
  assert.ok(cleaned.includes('\\*\\*kalın\\*\\*'));

  // 12. 20 ürün + 1000 karakter not -> MAX_ITEMS_SHOWN=8, NOTE_MAX_CHARS=300, alan <=1024, toplam <=6000
  const manyItems = Array.from({ length: 20 }, (_, i) => ({
    productId: `P${i}`,
    title: `Ürün ${i + 1} @everyone`,
    quantity: 1,
    price: '10.00',
    total: '10.00',
  }));
  const hugeOrder = makeSampleOrder({
    lineItems: manyItems,
    note: 'A'.repeat(1000),
  });
  const payload = buildOrderNotificationPayload({ order: hugeOrder, moneyEmoji: '<:808643flyingmoney:9988776655>' });
  const ej = payload.embeds[0].toJSON();
  assert.equal(ej.color, 0xF1C40F);
  assert.equal(ej.footer.text, 'Piyade World • Shopier Sipariş');
  assert.deepEqual(payload.allowedMentions, {
    parse: ['everyone'],
  });
  const prodField = ej.fields.find((f) => f.name.includes('Ürünler'));
  assert.match(prodField.value, /\+12 ürün daha/);
  const noteField = ej.fields.find((f) => f.name.includes('Müşteri Notu'));
  assert.ok(noteField.value.length < 400);
  let totalChars = (ej.title?.length || 0) + (ej.description?.length || 0) + (ej.footer?.text?.length || 0);
  for (const f of ej.fields) {
    assert.ok(f.value.length <= 1024);
    totalChars += f.name.length + f.value.length;
  }
  assert.ok(totalChars <= 6000);

  // 11b. Başarısız ödeme -> ping YOK!
  const failedOrder = makeSampleOrder({ paymentStatus: 'failed' });
  const failedPayload = buildOrderNotificationPayload({ order: failedOrder });
  assert.deepEqual(failedPayload.allowedMentions.roles, []);
  assert.ok(!failedPayload.content.includes('<@&'));

  // 15. Müşteri verisi azlığı: e-posta, telefon, adres, TC, vergi no YOK; yalnızca "Ahmet Y."
  assert.equal(formatCustomerPrivacyName(hugeOrder), 'Ahmet Y.');
  const serializedDefault = JSON.stringify(payload);
  for (const forbidden of [
    'ahmet.gizli@example.com',
    'ahmet.fatura@example.com',
    '+905551112233',
    'Çok Gizli Mahalle',
    'Kadıköy',
    '12345678901',
    '9876543210',
    'Yılmaz',
  ]) {
    assert.ok(!serializedDefault.includes(forbidden), `Kişisel veri sızdı: ${forbidden}`);
  }

  // 15b. SHOW_CONTACT=true -> yalnızca e-posta/telefon eklenir, adres/TC/vergi no ASLA eklenmez!
  const contactPayload = buildOrderNotificationPayload({
    order: hugeOrder,
    config: { ...integrationsConfig.SHOPIER, SHOW_CONTACT: true },
  });
  const serializedContact = JSON.stringify(contactPayload);
  assert.ok(serializedContact.includes('ahmet.gizli@example.com'));
  assert.ok(serializedContact.includes('+905551112233'));
  assert.ok(!serializedContact.includes('Çok Gizli Mahalle'));
  assert.ok(!serializedContact.includes('12345678901'));
  assert.ok(!serializedContact.includes('9876543210'));

  // 14. Emoji çözümleme: statik, animasyonlu, bulunamadı -> 💸
  const r1 = new ShopierEmojiResolver();
  const gStatic = createMockGuild({ emojis: [{ id: '111', name: '808643flyingmoney', animated: false }] }).guild;
  await r1.resolve(gStatic);
  assert.equal(r1.getEmoji(), '<:808643flyingmoney:111>');

  const r2 = new ShopierEmojiResolver();
  const gAnim = createMockGuild({ emojis: [{ id: '222', name: '808643flyingmoney', animated: true }] }).guild;
  await r2.resolve(gAnim);
  assert.equal(r2.getEmoji(), '<a:808643flyingmoney:222>');

  const r3 = new ShopierEmojiResolver();
  const gNone = createMockGuild({ emojis: [] }).guild;
  await r3.resolve(gNone);
  assert.equal(r3.getEmoji(), '💸');
  assert.equal(r3.getStatus().found, false);
});

// ============================================================================
// 16. CLAIM / BIRAK / TAMAMLANDI BUTONLARI VE YENİDEN BAŞLATMA SONRASI
// ============================================================================

test('16. Claim / Bırak / Tamamlandı düğmeleri (yetki, eşzamanlı kilit, yeniden başlatma, bilinmeyen sipariş)', async () => {
  const db = createInMemoryDb();
  const { guild, orderCh } = createMockGuild();
  const svc = createShopierService({
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
    db,
    logger: createMockLogger(),
  });
  svc._guild = guild;
  svc.notifier.setGuild(guild);

  const ord = makeSampleOrder({ id: 'ORD-BTN-1' });
  svc.state.cacheTransientOrder(ord);
  svc.state.enqueueNotification({ orderId: 'ORD-BTN-1', kind: 'order' });
  await svc.notifier.processQueue();
  assert.equal(orderCh.sent.length, 1);
  const msg = orderCh.sent[0];

  const staffRoleId = integrationsConfig.SHOPIER.PING_ROLE_IDS[0];
  const devRoleId = rootConfig.ROLES.DEVELOPER;

  // Yetkisiz üye -> ephemeral red
  const unauthInt = createButtonInteraction({
    customId: 'shop_claim:ORD-BTN-1',
    userId: 'u_unauth',
    displayName: 'Normal Üye',
    roleIds: ['9999999'],
    message: msg,
  });
  await svc.handleButton(unauthInt);
  assert.ok(unauthInt._result.replied?.content.includes('❌'));

  // Bilinmeyen sipariş -> ephemeral "Bu sipariş bulunamadı"
  const unknownInt = createButtonInteraction({
    customId: 'shop_claim:ORD-YOK-999',
    userId: 'u_staff1',
    displayName: 'Yetkili 1',
    roleIds: [staffRoleId],
    message: msg,
  });
  await svc.handleButton(unknownInt);
  assert.match(unknownInt._result.replied?.content, /bulunamadı/i);

  // Eşzamanlı iki yetkili aynı anda İlgileniyorum'a basar -> yalnızca İLKİ kazanır
  const staff1Int = createButtonInteraction({
    customId: 'shop_claim:ORD-BTN-1',
    userId: 'u_staff1',
    displayName: 'Yetkili Bir',
    roleIds: [staffRoleId],
    message: msg,
  });
  const staff2Int = createButtonInteraction({
    customId: 'shop_claim:ORD-BTN-1',
    userId: 'u_staff2',
    displayName: 'Yetkili İki',
    roleIds: [staffRoleId],
    message: msg,
  });
  await Promise.all([svc.handleButton(staff1Int), svc.handleButton(staff2Int)]);
  assert.ok(staff1Int._result.updated);
  assert.ok(staff2Int._result.replied?.content.includes('başka bir yetkili'));
  assert.equal(db.getShopierState().orders['ORD-BTN-1'].claimedBy, 'u_staff1');

  // Başka yetkili bırakamaz
  const unclaimWrong = createButtonInteraction({
    customId: 'shop_unclaim:ORD-BTN-1',
    userId: 'u_staff2',
    displayName: 'Yetkili İki',
    roleIds: [staffRoleId],
    message: msg,
  });
  await svc.handleButton(unclaimWrong);
  assert.ok(unclaimWrong._result.replied?.content.includes('❌'));

  // Bot yeniden başladı -> yeni servis örneği aynı veritabanıyla "Bırak" ve "Tamamlandı" çalıştırır!
  const dbRestart = db.cloneForRestart();
  const svcRestart = createShopierService({
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
    db: dbRestart,
    logger: createMockLogger(),
  });
  svcRestart._guild = guild;
  svcRestart.notifier.setGuild(guild);

  const unclaimOk = createButtonInteraction({
    customId: 'shop_unclaim:ORD-BTN-1',
    userId: 'u_staff1',
    displayName: 'Yetkili Bir',
    roleIds: [staffRoleId],
    message: msg,
  });
  await svcRestart.handleButton(unclaimOk);
  assert.ok(unclaimOk._result.updated);
  assert.equal(dbRestart.getShopierState().orders['ORD-BTN-1'].claimedBy, null);

  // Yeniden üstlenip Developer ile Tamamlandı'ya bas -> yeşil embed ve butonlar kalkar
  const claimAgain = createButtonInteraction({
    customId: 'shop_claim:ORD-BTN-1',
    userId: 'u_staff2',
    displayName: 'Yetkili İki',
    roleIds: [staffRoleId],
    message: msg,
  });
  await svcRestart.handleButton(claimAgain);

  const doneByDev = createButtonInteraction({
    customId: 'shop_done:ORD-BTN-1',
    userId: 'u_dev',
    displayName: 'Dev Reis',
    roleIds: [devRoleId],
    message: msg,
  });
  await svcRestart.handleButton(doneByDev);
  assert.ok(doneByDev._result.updated);
  assert.equal(doneByDev._result.updated.embeds[0].toJSON().color, integrationsConfig.SHOPIER.DONE_COLOR);
  assert.deepEqual(doneByDev._result.updated.components, []);
  assert.ok(dbRestart.getShopierState().orders['ORD-BTN-1'].completedAt);

  svc.shutdown();
  svcRestart.shutdown();
});

// ============================================================================
// 17. GÖNDERİM KUYRUĞU (GEÇİCİ 429/5XX VE KALICI 50013 HATA + 24 SAAT DENEME)
// ============================================================================

test('17. Gönderim kuyruğu: geçici Discord 429/500 yeniden deneme ve kalıcı 50013 uyarısı + 24 sa deneme', async () => {
  let fakeNow = Date.parse('2026-12-11T20:00:00Z');
  const db = createInMemoryDb();
  const sendErrors = [
    { status: 429, retryAfter: 3, message: 'Rate limited' },
    { code: 50013, message: 'Missing Permissions' },
  ];
  const { guild, orderCh, alertCh } = createMockGuild({ sendErrorQueue: sendErrors });
  const svc = createShopierService({
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
    db,
    nowFn: () => fakeNow,
    logger: createMockLogger(),
  });
  svc._guild = guild;
  svc.notifier.setGuild(guild);

  const ord = makeSampleOrder({ id: 'ORD-Q-1' });
  svc.state.cacheTransientOrder(ord);
  svc.state.enqueueNotification({ orderId: 'ORD-Q-1', kind: 'order', now: fakeNow });

  // 1. Deneme -> 429 (3 sn sonra yeniden planlanır, kuyrukta kalır)
  await svc.notifier.processQueue();
  assert.equal(orderCh.sent.length, 0);
  assert.equal(svc.state.getQueue().length, 1);
  assert.equal(svc.state.getQueue()[0].lastErrorCode, 'DISCORD_429');
  assert.equal(svc.state.getQueue()[0].nextAt, fakeNow + 3000);

  // 2. Deneme (3 sn sonra) -> 50013 kalıcı izin hatası -> ALERT kanalına kişisel verisiz uyarı gider, kuyrukta kalır!
  fakeNow += 3000;
  await svc.notifier.processQueue();
  assert.equal(orderCh.sent.length, 0);
  assert.equal(alertCh.sent.length, 1);
  assert.ok(alertCh.sent[0].content.includes('ORD-Q-1'));
  assert.ok(alertCh.sent[0].content.includes('1.250,00 ₺'));
  assert.ok(!alertCh.sent[0].content.includes('Ahmet'));
  assert.ok(!alertCh.sent[0].content.includes('example.com'));
  assert.equal(svc.state.getQueue().length, 1);
  assert.equal(svc.state.getQueue()[0].permanentAlertSent, true);

  // 3. Deneme (5 dk sonra, izin düzeldi) -> nihayet teslim edilir ve kuyruk boşalır (tek ana mesaj!)
  fakeNow += 5 * 60 * 1000;
  await svc.notifier.processQueue();
  assert.equal(orderCh.sent.length, 1);
  assert.equal(svc.state.getQueue().length, 0);
  assert.ok(db.getShopierState().orders['ORD-Q-1'].messageId);
  svc.shutdown();
});

// ============================================================================
// 18. WATCHDOG (5 DK YOKLAMA YOKLUĞU, 30 DK COOLDOWN, DÜZELME + KAÇAN SİPARİŞ)
// ============================================================================

test('18. Watchdog: 5 dk kesinti uyarısı, 30 dk cooldown ve düzelme bildirimi + kaçan siparişi yakalama', async () => {
  let fakeNow = Date.parse('2026-12-11T20:00:00Z');
  let failApi = true;
  const mockShopier = await startMockShopierServer((req, res) => {
    if (failApi) {
      res.writeHead(503);
      return res.end('Unavailable');
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Shopier-Pagination-Total-Pages': '1' });
    return res.end(JSON.stringify([makeSampleOrder({ id: 'ORD-AFTER-OUTAGE' })]));
  });

  const db = createInMemoryDb();
  const { guild, orderCh, alertCh } = createMockGuild();
  const svc = createShopierService({
    config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN },
    db,
    nowFn: () => fakeNow,
    sleepImpl: async () => {},
    logger: createMockLogger(),
  });
  svc._guild = guild;
  svc.notifier.setGuild(guild);
  svc._startedAt = fakeNow;
  svc.state.markInitialized(fakeNow - 60_000);

  try {
    // 3 dk sonra: henüz uyarı yok
    fakeNow += 3 * 60 * 1000;
    const w1 = await svc.checkWatchdog();
    assert.equal(w1.alerted, false);

    // 6 dk sonra (5 dk geçti): turuncu uyarı + yönetim alert rolleri (tanımlıysa)
    fakeNow += 3 * 60 * 1000;
    const w2 = await svc.checkWatchdog();
    assert.equal(w2.alerted, true);
    assert.equal(alertCh.sent.length, 1);
    assert.deepEqual(alertCh.sent[0].allowedMentions.roles, integrationsConfig.SHOPIER.ALERT_PING_ROLE_IDS || []);

    // 10 dk sonra (30 dk cooldown içinde): ikinci uyarı GİTMEZ
    fakeNow += 10 * 60 * 1000;
    const w3 = await svc.checkWatchdog();
    assert.equal(w3.alerted, false);
    assert.equal(w3.cooldown, true);
    assert.equal(alertCh.sent.length, 1);

    // API düzeldi -> yoklama başarır -> pingsiz "✅ Shopier bağlantısı düzeldi" + kaçan sipariş bildirilir!
    failApi = false;
    await svc.poller.pollOnce({ manual: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(alertCh.sent.length, 2);
    assert.match(alertCh.sent[1].content, /düzeldi/i);
    assert.deepEqual(alertCh.sent[1].allowedMentions.roles, []);
    assert.equal(orderCh.sent.length, 1);
  } finally {
    svc.shutdown();
    await mockShopier.close();
  }
});

// ============================================================================
// 19. ENSURE WEBHOOK SUBSCRIPTIONS & RAILWAY_PUBLIC_DOMAIN TÜRETME
// ============================================================================

test('19. ensureWebhookSubscriptions: oluşturma, sır yokken yeniden kurma, çift temizleme, RAILWAY_PUBLIC_DOMAIN ve URL yokken devre dışı', async () => {
  // 19a. RAILWAY_PUBLIC_DOMAIN türetme ve URL yokken devre dışı
  const derived = integrationsConfig.resolveShopierWebhookUrl({ RAILWAY_PUBLIC_DOMAIN: 'bot-prod.up.railway.app' });
  assert.equal(derived.url, 'https://bot-prod.up.railway.app/webhooks/shopier');
  assert.equal(derived.source, 'RAILWAY_PUBLIC_DOMAIN');

  const noneUrl = integrationsConfig.resolveShopierWebhookUrl({});
  assert.equal(noneUrl.url, null);
  assert.equal(noneUrl.source, 'NONE');

  // 19b. Uzak sunucuda: 2 adet order.created (sırrı bilinmiyor!) + başka uygulamanın URL'si var
  let nextWhId = 500;
  let remoteWebhooks = [
    { id: '101', event: 'order.created', url: 'https://bot-prod.up.railway.app/webhooks/shopier' },
    { id: '102', event: 'order.created', url: 'https://bot-prod.up.railway.app/webhooks/shopier' },
    { id: '999', event: 'order.created', url: 'https://other-app.example.com/hook' },
  ];

  const mockShopier = await startMockShopierServer((req, res) => {
    if (req.method === 'GET' && req.path === '/v1/webhooks') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Shopier-Pagination-Total-Pages': '1' });
      return res.end(JSON.stringify(remoteWebhooks));
    }
    if (req.method === 'DELETE' && req.path.startsWith('/v1/webhooks/')) {
      const id = req.path.split('/').pop();
      remoteWebhooks = remoteWebhooks.filter((w) => w.id !== id);
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'POST' && req.path === '/v1/webhooks') {
      const created = {
        id: String(nextWhId++),
        event: req.body.event,
        url: req.body.url,
        token: req.body.event === 'order.created' ? SECRET_WH_ORDER : SECRET_WH_REFUND,
      };
      remoteWebhooks.push({ id: created.id, event: created.event, url: created.url });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(created));
    }
    res.writeHead(404);
    res.end();
  });

  const db = createInMemoryDb();
  const logger = createMockLogger();
  const client = new ShopierClient({ token: SECRET_TOKEN, apiBase: mockShopier.baseUrl, sleepImpl: async () => {} });
  const envWithRailway = integrationsConfig.resolveShopierEnv({
    SHOPIER_TOKEN: SECRET_TOKEN,
    RAILWAY_PUBLIC_DOMAIN: 'bot-prod.up.railway.app',
  });
  const svc = createShopierService({
    config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN, RAILWAY_PUBLIC_DOMAIN: 'bot-prod.up.railway.app' },
    db,
    logger,
  });

  try {
    // İlk çalıştırma: sırrı bilinmeyen 101 & 102 silinir, order.created + refund.requested kurulur, 999'a DOKUNULMAZ!
    const res1 = await ensureWebhookSubscriptions({ client, state: svc.state, env: envWithRailway, logger });
    assert.equal(res1.active, true);
    assert.equal(res1.deleted, 2);
    assert.equal(res1.created, 2);
    assert.ok(remoteWebhooks.some((w) => w.id === '999'));
    assert.equal(remoteWebhooks.filter((w) => w.url.includes('bot-prod')).length, 2);
    assert.equal(svc.state.getWebhookState().subscriptions['order.created'].secret, SECRET_WH_ORDER);

    // İkinci çalıştırma (çift kopya enjekte edelim): fazlalık silinir, mevcut sırlar korunur (kept=2)
    remoteWebhooks.push({ id: '777', event: 'order.created', url: 'https://bot-prod.up.railway.app/webhooks/shopier' });
    const res2 = await ensureWebhookSubscriptions({ client, state: svc.state, env: envWithRailway, logger });
    assert.equal(res2.kept, 2);
    assert.equal(res2.deleted, 1);
    assert.equal(res2.created, 0);

    // URL yokken: devre dışı, hata atmaz
    const envNoUrl = integrationsConfig.resolveShopierEnv({ SHOPIER_TOKEN: SECRET_TOKEN });
    const res3 = await ensureWebhookSubscriptions({ client, state: svc.state, env: envNoUrl, logger });
    assert.equal(res3.ok, true);
    assert.equal(res3.active, false);
  } finally {
    svc.shutdown();
    await mockShopier.close();
  }
});

// ============================================================================
// 20 & 21. /entegrasyon KOMUTU VE KONSOL / LOG / DB SIZINTI TARAMASI
// ============================================================================

test('20-21. /entegrasyon komutu (Developer yetki, durum, test, yoklama, webhook-yenile) ve tam gizli bilgi/PII taraması', async () => {
  let whSeq = 800;
  let remoteHooks = [];
  const sampleOrders = [makeSampleOrder({ id: 'ORD-CMD-1', dateCreated: new Date().toISOString() })];

  const mockShopier = await startMockShopierServer((req, res) => {
    if (req.path === '/v1/shop/owner') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          id: 'owner_1',
          firstName: 'GizliSahipAd',
          lastName: 'GizliSahipSoyad',
          contact: { email: 'owner@gizli.com', phone: '+905550000000' },
        })
      );
    }
    if (req.path === '/v1/orders') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Shopier-Pagination-Total-Pages': '1' });
      return res.end(JSON.stringify(sampleOrders));
    }
    if (req.path === '/v1/webhooks' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Shopier-Pagination-Total-Pages': '1' });
      return res.end(JSON.stringify(remoteHooks));
    }
    if (req.path === '/v1/webhooks' && req.method === 'POST') {
      const created = {
        id: String(whSeq++),
        event: req.body.event,
        url: req.body.url,
        token: req.body.event === 'order.created' ? SECRET_WH_ORDER : SECRET_WH_REFUND,
      };
      remoteHooks.push({ id: created.id, event: created.event, url: created.url });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(created));
    }
    if (req.path.startsWith('/v1/webhooks/') && req.method === 'DELETE') {
      const id = req.path.split('/').pop();
      remoteHooks = remoteHooks.filter((h) => h.id !== id);
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });

  const db = createInMemoryDb();
  const unmentionableRole = integrationsConfig.SHOPIER.PING_ROLE_IDS[0];
  const { guild, orderCh } = createMockGuild({
    unmentionableRoleIds: [unmentionableRole],
    botHasMentionEveryone: false,
  });
  const logger = createMockLogger();

  const svc = createShopierService({
    config: { ...integrationsConfig.SHOPIER, API_BASE: mockShopier.baseUrl },
    envObj: { SHOPIER_TOKEN: SECRET_TOKEN, RAILWAY_PUBLIC_DOMAIN: 'piyade-bot.up.railway.app' },
    db,
    sleepImpl: async () => {},
    logger,
  });

  function makeSlashInteraction({ sub, roleIds, etiketle = false }) {
    const out = { deferred: false, replied: null, edited: null };
    return {
      guild,
      member: {
        id: 'u_cmd',
        roles: { cache: new Collection(roleIds.map((r) => [r, { id: r }])) },
      },
      options: {
        getSubcommandGroup: () => 'shopier',
        getSubcommand: () => sub,
        getBoolean: (name) => (name === 'etiketle' ? etiketle : null),
      },
      deferReply: async (opts) => {
        out.deferred = opts;
      },
      reply: async (payload) => {
        out.replied = payload;
        return payload;
      },
      editReply: async (payload) => {
        out.edited = payload;
        return payload;
      },
      _out: out,
    };
  }

  try {
    // 20a. Komut meta verisi kontrolü
    const json = entegrasyonCmd.data.toJSON();
    assert.equal(json.name, 'entegrasyon');
    assert.equal(json.name_localizations['en-US'], 'integrations');
    assert.equal(json.description, 'Entegrasyonları yönet (sadece Developer) 🔌');

    // Açılış akışını çalıştır + saatlik özeti tetikle
    await svc.initForGuild(guild, null);
    svc.logHourlySummary();

    // 20b. Developer OLMAYAN üye reddedilir
    const nonDevInt = makeSlashInteraction({ sub: 'durum', roleIds: [integrationsConfig.SHOPIER.PING_ROLE_IDS[0]] });
    await entegrasyonCmd.execute(nonDevInt, { shopierService: svc });
    assert.ok(nonDevInt._out.replied?.content.includes('❌'));

    // 20c. /entegrasyon shopier durum
    const durumInt = makeSlashInteraction({ sub: 'durum', roleIds: [rootConfig.ROLES.DEVELOPER] });
    await entegrasyonCmd.execute(durumInt, { shopierService: svc });
    const durumStr = JSON.stringify(durumInt._out.edited);
    assert.ok(durumStr.includes('Shopier Entegrasyon Durumu'));
    assert.ok(durumStr.includes('Etiketlenemiyor')); // Rol etiketlenebilirlik uyarısı görünmeli!
    assert.ok(!durumStr.includes(SECRET_TOKEN));
    assert.ok(!durumStr.includes(SECRET_WH_ORDER));
    assert.ok(!durumStr.includes(SECRET_WH_REFUND));
    assert.ok(!durumStr.includes('ahmet.gizli@example.com'));

    // 20d. /entegrasyon shopier test (etiketle: false -> ping yok, düğme devre dışı, DB'de gerçek kayıt açılmaz)
    const beforeTracked = Object.keys(db.getShopierState().orders).length;
    const beforeSent = orderCh.sent.length;
    const testNoPing = makeSlashInteraction({ sub: 'test', roleIds: [rootConfig.ROLES.DEVELOPER], etiketle: false });
    await entegrasyonCmd.execute(testNoPing, { shopierService: svc });
    assert.equal(orderCh.sent.length, beforeSent + 1);
    const testMsg1 = orderCh.sent[orderCh.sent.length - 1];
    assert.ok(testMsg1.content.includes('TEST'));
    assert.deepEqual(testMsg1.allowedMentions.roles, []);
    assert.equal(testMsg1.components[0].components[0].data.disabled, true);
    assert.equal(Object.keys(db.getShopierState().orders).length, beforeTracked);

    // 20e. /entegrasyon shopier test (etiketle: true -> yönetim mağaza kipine göre etiketlenir, düğme hâlâ devre dışı)
    const testWithPing = makeSlashInteraction({ sub: 'test', roleIds: [rootConfig.ROLES.DEVELOPER], etiketle: true });
    await entegrasyonCmd.execute(testWithPing, { shopierService: svc });
    const testMsg2 = orderCh.sent[orderCh.sent.length - 1];
    assert.deepEqual(testMsg2.allowedMentions, { parse: ['everyone'] });
    assert.equal(testMsg2.components[0].components[0].data.disabled, true);

    // 20f. /entegrasyon shopier yoklama
    const pollInt = makeSlashInteraction({ sub: 'yoklama', roleIds: [rootConfig.ROLES.DEVELOPER] });
    await entegrasyonCmd.execute(pollInt, { shopierService: svc });
    assert.match(pollInt._out.edited.content, /Manuel yoklama tamamlandı/);

    // 20g. /entegrasyon shopier webhook-yenile (sır GÖSTERİLMEZ)
    const whInt = makeSlashInteraction({ sub: 'webhook-yenile', roleIds: [rootConfig.ROLES.DEVELOPER] });
    await entegrasyonCmd.execute(whInt, { shopierService: svc });
    assert.match(whInt._out.edited.content, /yeniden kuruldu/);
    assert.ok(!whInt._out.edited.content.includes(SECRET_WH_ORDER));
    assert.ok(!whInt._out.edited.content.includes(SECRET_WH_REFUND));

    // 21. KONSOL LOG VE VERİTABANI TAM SIZINTI TARAMASI
    const allLogs = logger.allText();
    const dbDump = db.dumpJson();
    for (const secretOrPii of [
      SECRET_TOKEN,
      'owner@gizli.com',
      'GizliSahipAd',
      'ahmet.gizli@example.com',
      '+905551112233',
      'Çok Gizli Mahalle',
      '12345678901',
      '9876543210',
    ]) {
      assert.ok(!allLogs.includes(secretOrPii), `Log sızıntısı: ${secretOrPii}`);
      assert.ok(!dbDump.includes(secretOrPii), `Veritabanı PII/token sızıntısı: ${secretOrPii}`);
    }
    assert.ok(!allLogs.includes(SECRET_WH_ORDER), 'Webhook sırrı loga sızdı!');
    assert.ok(!allLogs.includes(SECRET_WH_REFUND), 'Webhook sırrı loga sızdı!');
  } finally {
    svc.shutdown();
    await mockShopier.close();
  }
});

// ============================================================================
// 22. GERÇEK DATABASE.JS INIT/SAVE KALICILIK VE PII TEMİZLİĞİ
// ============================================================================

test('22. database.js shopierState init/save kalıcılık döngüsü (yeniden başlatmada korunur, kazaen PII temizlenir)', () => {
  database.init();
  const sampleState = {
    initializedAt: 1730000000000,
    lastPollAt: 1730000030000,
    lastPollOk: true,
    lastError: null,
    webhook: {
      id: 'wh_1',
      url: 'https://example.up.railway.app/webhooks/shopier',
      secret: 'whsec_persist_test',
      createdAt: 1730000000000,
      lastEventAt: 1730000020000,
      subscriptions: {
        'order.created': { id: 'wh_1', url: 'https://example.up.railway.app/webhooks/shopier', secret: 'whsec_persist_test', createdAt: 1730000000000 },
      },
      seenWebhookIds: { ev_1: 1730000020000 },
    },
    orders: {
      'ORD-PERSIST-1': {
        firstSeenAt: 1730000001000,
        notifiedAt: 1730000002000,
        notifiedKind: 'notified',
        messageId: '999888777',
        channelId: '1581743616634654801',
        status: 'unfulfilled',
        paymentStatus: 'paid',
        total: '450.00',
        currency: 'TRY',
        claimedBy: '111222333',
        completedAt: null,
        refundNotified: false,
        // Kazaen PII sızdırılmaya çalışılsa bile database._normalizeShopierState atmalı!
        email: 'kazaen@sizan.com',
        address: 'Gizli Sokak 1',
      },
    },
    queue: [
      { orderId: 'ORD-PERSIST-2', kind: 'order', attempts: 1, nextAt: 1730000050000, firstEnqueuedAt: 1730000040000 },
    ],
  };

  database.setShopierState(sampleState, { immediate: true });

  // Diskten yeniden yükle (bot restart simülasyonu)
  database.init();
  const reloaded = database.getShopierState();
  assert.equal(reloaded.initializedAt, 1730000000000);
  assert.equal(reloaded.orders['ORD-PERSIST-1'].messageId, '999888777');
  assert.equal(reloaded.orders['ORD-PERSIST-1'].claimedBy, '111222333');
  assert.equal(reloaded.orders['ORD-PERSIST-1'].email, undefined);
  assert.equal(reloaded.orders['ORD-PERSIST-1'].address, undefined);
  assert.equal(reloaded.queue.length, 1);
  assert.equal(reloaded.queue[0].orderId, 'ORD-PERSIST-2');
  assert.equal(reloaded.webhook.subscriptions['order.created'].id, 'wh_1');
});
