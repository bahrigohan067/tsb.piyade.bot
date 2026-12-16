/**
 * Piyade AI Dayanıklılık, Hızlı Geçiş, Hedging, Model Keşfi, Etkileşim (10062) ve Telemetri Testleri
 *
 * - Tüm testler sahte saat (fake clock) ve komut dosyasıyla yönetilen mock sağlayıcı kullanır.
 * - Gerçek Gemini API'ye veya gerçek Discord'a HİÇBİR istek atılmaz.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ChannelType, Collection, MessageFlags } = require('discord.js');

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-ai-resilience-test-'));
process.env.DATA_DIR = tempDataDir;
process.env.API_SECRET = 'test-resilience-secret-12345';
process.env.GUILD_ID = '1559313292651008040';

const config = require('../config');
const database = require('../src/utils/database');
const { LlmProvider } = require('../src/ai/providers/LlmProvider');
const { GeminiProvider, buildThinkingConfig } = require('../src/ai/providers/GeminiProvider');
const { KnowledgeBase } = require('../src/ai/knowledgeBase');
const { RoleReader } = require('../src/ai/roleReader');
const { AiManager } = require('../src/ai/aiManager');
const {
  AI_ERROR_CLASSES,
  classifyProviderError,
  getUserMessageForError,
} = require('../src/ai/errors');
const { ModelChainManager, rankDiscoveredModels } = require('../src/ai/modelChain');
const { ResilientGenerator } = require('../src/ai/generate');
const { AiMetrics, computePercentile } = require('../src/ai/metrics');
const { safeDeferReply, safeDeferUpdate, safeRespond } = require('../src/ai/interactionSafety');
const aiCommand = require('../src/commands/ai');
const profanityFilter = require('../src/utils/profanityFilter');

function createFakeClock(startMs = Date.parse('2026-12-03T12:00:00Z')) {
  let now = startMs;
  let nextId = 1;
  const timers = new Map();

  const setTimeoutFn = (fn, delay = 0) => {
    const id = nextId++;
    timers.set(id, { id, fn, runAt: now + Math.max(0, Number(delay) || 0), interval: null });
    return { _id: id, unref() {} };
  };
  const clearTimeoutFn = (handle) => {
    if (handle && handle._id) timers.delete(handle._id);
  };
  const setIntervalFn = (fn, delay = 1000) => {
    const id = nextId++;
    const step = Math.max(1, Number(delay) || 1000);
    timers.set(id, { id, fn, runAt: now + step, interval: step });
    return { _id: id, unref() {} };
  };
  const clearIntervalFn = clearTimeoutFn;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  const advanceBy = async (ms) => {
    const target = now + Math.max(0, Number(ms) || 0);
    await flushMicrotasks();
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.runAt <= target && (!earliest || t.runAt < earliest.runAt)) {
          earliest = t;
        }
      }
      if (!earliest) break;
      now = earliest.runAt;
      if (earliest.interval) {
        earliest.runAt = now + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      earliest.fn();
      await flushMicrotasks();
    }
    now = target;
    await flushMicrotasks();
  };

  return {
    nowFn: () => now,
    setNow: (ms) => {
      now = ms;
    },
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advanceBy,
    flushMicrotasks,
  };
}

function resetAiDb() {
  database.data.ai = {
    settings: { enabled: null, imageEnabled: null, updatedAt: null, updatedBy: null },
    threads: {},
    consents: {},
    bans: {},
    dailyCounters: {
      day: '2026-12-03',
      requests: 0,
      tokens: 0,
      images: 0,
      errors: 0,
      refusals: 0,
      rateLimited: 0,
      violations: 0,
      secretSanitized: 0,
    },
    knowledgeMeta: { version: null, chunkCount: 0, updatedAt: null },
    modelChainCache: { models: [], updatedAt: null },
  };
  database.save();
}

function makeHttpErr(status, message = `HTTP ${status}`, { code = null, retryAfterMs = null } = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code || `HTTP_${status}`;
  err.retryAfterMs = retryAfterMs;
  err.retryable = status === 503 || status === 500 || status === 429;
  return err;
}

class ScriptedProvider extends LlmProvider {
  constructor({ models = [], streamFn = null, generateFn = null, listModelsFn = null } = {}) {
    super({ name: 'scripted' });
    this.models = models;
    this.streamFn = streamFn;
    this.generateFn = generateFn;
    this.listModelsFn = listModelsFn;
    this.calls = [];
    this.probeCalls = [];
  }

  async listModels(opts) {
    if (typeof this.listModelsFn === 'function') return this.listModelsFn(opts);
    return this.models;
  }

  async stream(req, onChunk) {
    this.calls.push({ model: req.model, req });
    if (typeof this.streamFn === 'function') {
      return this.streamFn(req, onChunk);
    }
    const text = `Yanıt (${req.model})`;
    if (onChunk) await onChunk(text, text);
    return {
      text,
      blocked: false,
      blockReason: null,
      finishReason: 'STOP',
      usage: { promptTokens: 50, outputTokens: 20, totalTokens: 70 },
      toolCalls: [],
      model: req.model,
    };
  }

  async generate(req) {
    if (typeof this.generateFn === 'function') return this.generateFn(req);
    return this.stream(req, null);
  }

  async probeModel(model, opts) {
    this.probeCalls.push({ model, opts });
    if (typeof this.generateFn === 'function') {
      return this.generateFn({ model, maxOutputTokens: 1, messages: [{ role: 'user', text: 'ok' }] });
    }
    return { text: 'ok', blocked: false, finishReason: 'STOP', usage: { totalTokens: 2 }, toolCalls: [], model };
  }
}

function createMockEnv({ slowThreadCreateMs = 0, slowChannelFetchMs = 0, clock = null } = {}) {
  const BOT_ID = 'bot_res_999';
  const channelsCache = new Collection();
  const membersCache = new Collection();
  const auditMessages = [];
  const reportMessages = [];
  const entryMsgMap = new Collection();
  let msgSeq = 1;
  let threadSeq = 1;

  const waitDelay = (ms) => {
    if (!ms || ms <= 0) return Promise.resolve();
    if (clock) {
      return new Promise((resolve) => clock.setTimeoutFn(resolve, ms));
    }
    return new Promise((resolve) => setTimeout(resolve, ms));
  };

  function makeMsg(channel, author, payload = {}, ts = Date.now()) {
    const id = String(200000000000000000n + BigInt(msgSeq++));
    const msg = {
      id,
      channelId: channel.id,
      channel,
      guild,
      client: { user: { id: BOT_ID } },
      author,
      member: membersCache.get(author.id) || null,
      content: payload.content || '',
      embeds: payload.embeds || [],
      components: payload.components || [],
      attachments: new Collection(),
      system: false,
      createdTimestamp: ts,
      edits: [],
      deleted: false,
      edit: async (patch) => {
        msg.edits.push({
          content: patch.content !== undefined ? patch.content : msg.content,
          components: patch.components !== undefined ? patch.components : msg.components,
        });
        if (patch.content !== undefined) msg.content = patch.content;
        if (patch.embeds !== undefined) msg.embeds = patch.embeds;
        if (patch.components !== undefined) msg.components = patch.components;
        return msg;
      },
      delete: async () => {
        msg.deleted = true;
      },
    };
    return msg;
  }

  function makeThread(name = '🌐 Test Kişisinin Sohbeti') {
    const tid = `888000000000000${String(threadSeq++).padStart(3, '0')}`;
    const msgMap = new Collection();
    const thread = {
      id: tid,
      name,
      type: ChannelType.PrivateThread,
      archived: false,
      deleted: false,
      typingCount: 0,
      messagesList: [],
      messages: {
        cache: msgMap,
        fetch: async ({ limit = 50 } = {}) => {
          const col = new Collection();
          for (const m of thread.messagesList.slice(-limit)) col.set(m.id, m);
          return col;
        },
      },
      members: { add: async () => {} },
      sendTyping: async () => {
        thread.typingCount += 1;
      },
      setArchived: async (v) => {
        thread.archived = Boolean(v);
      },
      send: async (payload) => {
        const nowTs = clock ? clock.nowFn() : Date.now();
        const m = makeMsg(thread, { id: BOT_ID, bot: true, username: 'PiyadeBot' }, payload, nowTs + msgSeq);
        thread.messagesList.push(m);
        msgMap.set(m.id, m);
        return m;
      },
      pushUserMessage: (member, content, ts = Date.now()) => {
        const m = makeMsg(thread, member.user, { content }, ts);
        m.member = member;
        thread.messagesList.push(m);
        msgMap.set(m.id, m);
        return m;
      },
      delete: async () => {
        thread.deleted = true;
        channelsCache.delete(tid);
      },
    };
    channelsCache.set(tid, thread);
    return thread;
  }

  const entryChannel = {
    id: config.AI.ENTRY_CHANNEL_ID,
    name: 'piyade-ai',
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    messages: { cache: entryMsgMap, fetch: async () => entryMsgMap },
    send: async (payload) => {
      const m = makeMsg(entryChannel, { id: BOT_ID, bot: true, username: 'PiyadeBot' }, payload);
      entryMsgMap.set(m.id, m);
      return m;
    },
    threads: {
      create: async (opts) => {
        await waitDelay(slowThreadCreateMs);
        return makeThread(opts.name);
      },
    },
  };
  channelsCache.set(entryChannel.id, entryChannel);

  const auditChannel = {
    id: config.STAFF_CHANNELS.AUDIT_LOG,
    name: 'web-audit',
    send: async (payload) => {
      auditMessages.push(payload);
      return { id: `aud_${auditMessages.length}` };
    },
  };
  channelsCache.set(auditChannel.id, auditChannel);

  const reportChannel = {
    id: '1599999999999999992',
    name: 'ai-reports',
    send: async (payload) => {
      await waitDelay(slowChannelFetchMs);
      reportMessages.push(payload);
      return { id: `rep_${reportMessages.length}` };
    },
  };
  channelsCache.set(reportChannel.id, reportChannel);

  const guild = {
    id: config.GUILD_ID,
    name: 'Piyade World',
    client: { user: { id: BOT_ID } },
    channels: {
      cache: channelsCache,
      fetch: async (id) => {
        await waitDelay(slowChannelFetchMs);
        return channelsCache.get(String(id)) || null;
      },
    },
    members: {
      me: { id: BOT_ID },
      cache: membersCache,
      fetch: async (id) => membersCache.get(String(id)) || null,
    },
  };

  function makeMember(id, { username = `u_${id}`, developer = false, registered = true } = {}) {
    const uid = String(id);
    const roles = new Collection();
    roles.set(guild.id, { id: guild.id, name: '@everyone', position: 0, managed: false });
    if (registered) {
      roles.set(config.ROLES.REGISTERED_CHECK, {
        id: config.ROLES.REGISTERED_CHECK,
        name: '♾️| Cengaver',
        position: 20,
        managed: false,
      });
    }
    if (developer) {
      roles.set(config.ROLES.DEVELOPER, {
        id: config.ROLES.DEVELOPER,
        name: '💻| DEVELOPER',
        position: 90,
        managed: false,
      });
    }
    const member = {
      id: uid,
      guild,
      displayName: username,
      user: { id: uid, username, globalName: username, bot: false },
      roles: { cache: roles },
    };
    membersCache.set(uid, member);
    return member;
  }

  return { guild, entryChannel, auditChannel, reportChannel, auditMessages, reportMessages, makeMember, makeThread };
}

function makeDeferrableInter({
  guild,
  member,
  customId = null,
  subcommand = null,
  options = {},
  channel = null,
  locale = 'tr',
  nowFn = () => Date.now(),
  throwOnDefer = null,
  throwOnRespond = null,
}) {
  const timeline = [];
  const replies = [];
  const editReplies = [];
  const followUps = [];
  const updates = [];
  const createdAt = nowFn();

  const inter = {
    customId,
    guild,
    channel,
    channelId: channel?.id || config.AI.ENTRY_CHANNEL_ID,
    member,
    user: member.user,
    client: guild.client,
    locale,
    replied: false,
    deferred: false,
    deferAtMs: null,
    deferType: null,
    timeline,
    replies,
    editReplies,
    followUps,
    updates,
    options: {
      getSubcommand: () => subcommand,
      getString: (k) => options[k] ?? null,
      getUser: (k) => options[k] ?? null,
    },
    deferReply: async (opts) => {
      if (throwOnDefer) throw throwOnDefer;
      inter.deferred = true;
      inter.deferAtMs = nowFn() - createdAt;
      inter.deferType = 'deferReply';
      timeline.push({ op: 'deferReply', at: inter.deferAtMs, opts });
    },
    deferUpdate: async () => {
      if (throwOnDefer) throw throwOnDefer;
      inter.deferred = true;
      inter.deferAtMs = nowFn() - createdAt;
      inter.deferType = 'deferUpdate';
      timeline.push({ op: 'deferUpdate', at: inter.deferAtMs });
    },
    reply: async (payload) => {
      if (throwOnRespond) throw throwOnRespond;
      inter.replied = true;
      replies.push(payload);
      timeline.push({ op: 'reply', at: nowFn() - createdAt, payload });
      return payload;
    },
    editReply: async (payload) => {
      if (throwOnRespond) throw throwOnRespond;
      inter.replied = true;
      editReplies.push(payload);
      timeline.push({ op: 'editReply', at: nowFn() - createdAt, payload });
      return payload;
    },
    followUp: async (payload) => {
      if (throwOnRespond) throw throwOnRespond;
      followUps.push(payload);
      timeline.push({ op: 'followUp', at: nowFn() - createdAt, payload });
      return payload;
    },
    update: async (payload) => {
      if (throwOnRespond) throw throwOnRespond;
      inter.replied = true;
      updates.push(payload);
      timeline.push({ op: 'update', at: nowFn() - createdAt, payload });
      return payload;
    },
  };
  return inter;
}

// =========================================================================
// 1. HIZLI GEÇİŞ (503 -> <= 250ms 2. MODEL -> 3. MODEL, SESSİZ)
// =========================================================================

test('1. Birincil 503 -> anında (<= 250ms) 2. model ve 3. modele sessiz geçiş; kullanıcı uyarı görmez', async () => {
  resetAiDb();
  const clock = createFakeClock();
  const env = createMockEnv({ clock });
  const kb = new KnowledgeBase();
  const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'];
  let failModels = new Set(['gemini-2.5-flash']);

  const provider = new ScriptedProvider({
    models,
    streamFn: async (req, onChunk) => {
      if (failModels.has(req.model)) {
        throw makeHttpErr(503, 'Model overloaded', { code: 'UNAVAILABLE' });
      }
      const txt = `Temiz cevap (${req.model})`;
      if (onChunk) await onChunk(txt, txt);
      return { text: txt, blocked: false, finishReason: 'STOP', usage: { totalTokens: 40 }, toolCalls: [], model: req.model };
    },
  });

  const mgr = new AiManager({
    config: {
      ...config.AI,
      MODEL_CHAIN: models,
      USER_COOLDOWN_SEC: 0,
      HEDGE_AFTER_MS: 4000,
      STREAM_EDIT_INTERVAL_MS: 250,
    },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    envObj: { AI_CHAT_API_KEY: 'AIzaTestKeyOnlySeparate1234567890' },
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  const user = env.makeMember('101', { username: 'Ali' });
  const thread = env.makeThread();
  database.setAiConsent(user.id, '1.0', { nowMs: clock.nowFn() });
  database.setAiThread(thread.id, { threadId: thread.id, ownerId: user.id, createdAt: clock.nowFn(), lastActiveAt: clock.nowFn() });

  // A) Birincil 503 -> anında 2. modele geçer (<= 250ms), kullanıcı uyarı görmez
  const t0 = Date.now();
  await mgr.handleMessageCreate(thread.pushUserMessage(user, 'Merhaba', clock.nowFn()));
  const elapsed1 = Date.now() - t0;
  assert.ok(elapsed1 <= 250, `Hızlı geçiş <= 250ms olmalıydı (${elapsed1}ms)`);
  const botMsg1 = thread.messagesList[thread.messagesList.length - 1];
  assert.equal(botMsg1.content, 'Temiz cevap (gemini-2.5-flash-lite)');
  assert.equal(botMsg1.edits.some((e) => /yoğunluk|yavaş|yeniden deniyorum/i.test(e.content)), false);

  // B) İkinci de 503 -> anında 3. modele geçer (<= 250ms), kullanıcı uyarı görmez
  failModels = new Set(['gemini-2.5-flash', 'gemini-2.5-flash-lite']);
  const t1 = Date.now();
  await mgr.handleMessageCreate(thread.pushUserMessage(user, 'İkinci soru', clock.nowFn() + 1000));
  const elapsed2 = Date.now() - t1;
  assert.ok(elapsed2 <= 250, `3. modele geçiş <= 250ms olmalıydı (${elapsed2}ms)`);
  const botMsg2 = thread.messagesList[thread.messagesList.length - 1];
  assert.equal(botMsg2.content, 'Temiz cevap (gemini-2.0-flash)');

  mgr.shutdown();
});

// =========================================================================
// 2. HEDGING (4 SN PARALEL YEDEK, KAZANAN DİĞERİNİ İPTAL EDER, BÜTÇE DOLUNCA HEDGE YOK)
// =========================================================================

test('2. 4 sn ilk-token gecikmesinde hedge açılır, hızlı olan kazanıp diğerini iptal eder; bütçe dolunca hedge kapanır ama failover sürer', async () => {
  const clock = createFakeClock();
  const metrics = new AiMetrics({ nowFn: clock.nowFn });
  const chainCfg = {
    MODEL_CHAIN: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    FIRST_TOKEN_TIMEOUT_MS: 9000,
    INTER_CHUNK_STALL_MS: 12000,
    TOTAL_TIMEOUT_MS: 60000,
    HEDGE_AFTER_MS: 4000,
    HEDGE_MAX_PER_HOUR: 1, // 1 hedge bütçesi
    MAX_ROUNDS: 1,
  };
  const modelChain = new ModelChainManager({ getConfig: () => chainCfg, nowFn: clock.nowFn, logger: { warn: () => {} } });
  const gen = new ResilientGenerator({
    modelChain,
    metrics,
    getConfig: () => chainCfg,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    randomFn: () => 0,
  });

  const abortedModels = [];
  const startedAtByModel = {};

  const provider = new ScriptedProvider({
    models: chainCfg.MODEL_CHAIN,
    streamFn: (req, onChunk) =>
      new Promise((resolve, reject) => {
        startedAtByModel[req.model] = clock.nowFn();
        req.signal?.addEventListener('abort', () => {
          abortedModels.push(req.model);
          const err = new Error('ABORTED');
          err.code = 'ABORTED';
          reject(err);
        });

        if (req.model === 'gemini-2.5-flash') {
          // Birincil çok yavaş (asla 9 sn içinde ilk token vermez)
          return;
        }
        // Yedek model 200 ms içinde ilk token + tam yanıt verir
        clock.setTimeoutFn(async () => {
          if (req.signal?.aborted) return;
          if (onChunk) await onChunk('Yedek kazandı!', 'Yedek kazandı!');
          resolve({
            text: 'Yedek kazandı!',
            blocked: false,
            finishReason: 'STOP',
            usage: { totalTokens: 30 },
            toolCalls: [],
            model: req.model,
          });
        }, 200);
      }),
  });

  // A) İlk istek: t=0 birincil başlar -> t=4000ms hedge başlar -> t=4200ms yedek kazanır, birincil iptal!
  const p1 = gen.generate({
    provider,
    systemPrompt: 'sys',
    messages: [{ role: 'user', text: 'soru 1' }],
    maxOutputTokens: 200,
  });

  await clock.advanceBy(4500);
  const res1 = await p1;
  assert.equal(res1.model, 'gemini-2.5-flash-lite');
  assert.equal(res1.hedged, true);
  assert.equal(res1.backupWon, true);
  assert.ok(abortedModels.includes('gemini-2.5-flash'), 'Kazanan gelince birincil istek abort edilmeli');
  assert.equal(startedAtByModel['gemini-2.5-flash-lite'] - startedAtByModel['gemini-2.5-flash'], 4000);
  assert.equal(metrics.getSnapshot().hedgeBackupWins, 1);

  // B) Bütçe (HEDGE_MAX_PER_HOUR = 1) doldu! İkinci istekte 4 sn'de hedge AÇILMAZ, 9 sn ilk-token timeout sonrası hızlı failover olur
  const started2 = {};
  const provider2 = new ScriptedProvider({
    models: chainCfg.MODEL_CHAIN,
    streamFn: (req, onChunk) =>
      new Promise((resolve, reject) => {
        started2[req.model] = clock.nowFn();
        req.signal?.addEventListener('abort', () => {
          const err = new Error('TIMEOUT_FIRST_TOKEN');
          err.code = 'TIMEOUT_FIRST_TOKEN';
          reject(err);
        });
        if (req.model === 'gemini-2.5-flash') return; // İlk token hiç gelmez
        clock.setTimeoutFn(async () => {
          if (onChunk) await onChunk('Failover ile yanıt', 'Failover ile yanıt');
          resolve({ text: 'Failover ile yanıt', blocked: false, finishReason: 'STOP', usage: { totalTokens: 20 }, toolCalls: [], model: req.model });
        }, 100);
      }),
  });

  const p2 = gen.generate({
    provider: provider2,
    systemPrompt: 'sys',
    messages: [{ role: 'user', text: 'soru 2' }],
    maxOutputTokens: 200,
  });

  await clock.advanceBy(5000);
  assert.equal(started2['gemini-2.5-flash-lite'], undefined, 'Hedge bütçesi dolunca 4 sn\'de paralel yedek açılmamalı');
  await clock.advanceBy(5000);
  const res2 = await p2;
  assert.equal(res2.model, 'gemini-2.5-flash-lite');
  assert.equal(res2.hedged, false);
  assert.equal(started2['gemini-2.5-flash-lite'] - started2['gemini-2.5-flash'], 9000);
});

// =========================================================================
// 3. AKIŞ ORTASINDA 12 SN DURAKSAMA (STALLED_STREAM) -> TEMİZ BAŞTAN ÜRETİM
// =========================================================================

test('3. Akış ortasında 12 sn duraksamada mevcut deneme iptal olur, sıradaki modelde temiz baştan üretilir', async () => {
  resetAiDb();
  const clock = createFakeClock();
  const env = createMockEnv({ clock });
  const kb = new KnowledgeBase();
  const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];

  const provider = new ScriptedProvider({
    models,
    streamFn: (req, onChunk) =>
      new Promise((resolve, reject) => {
        req.signal?.addEventListener('abort', () => {
          const e = new Error('STALLED_STREAM');
          e.code = 'STALLED_STREAM';
          reject(e);
        });

        if (req.model === 'gemini-2.5-flash') {
          // İlk parça 100ms'de gelir, sonra sonsuza kadar donar (> 12 sn -> STALLED_STREAM)
          clock.setTimeoutFn(async () => {
            if (onChunk) await onChunk('YARIM_BOZUK_CEVAP', 'YARIM_BOZUK_CEVAP');
          }, 100);
          return;
        }

        // İkinci model temiz baştan yanıt verir
        clock.setTimeoutFn(async () => {
          if (onChunk) await onChunk('TEMİZ_YENİ_CEVAP', 'TEMİZ_YENİ_CEVAP');
          resolve({
            text: 'TEMİZ_YENİ_CEVAP',
            blocked: false,
            finishReason: 'STOP',
            usage: { totalTokens: 35 },
            toolCalls: [],
            model: req.model,
          });
        }, 100);
      }),
  });

  const mgr = new AiManager({
    config: {
      ...config.AI,
      MODEL_CHAIN: models,
      INTER_CHUNK_STALL_MS: 12000,
      FIRST_TOKEN_TIMEOUT_MS: 9000,
      HEDGE_AFTER_MS: 4000,
      USER_COOLDOWN_SEC: 0,
      STREAM_EDIT_INTERVAL_MS: 250,
    },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  const user = env.makeMember('103', { username: 'Can' });
  const thread = env.makeThread();
  database.setAiConsent(user.id, '1.0', { nowMs: clock.nowFn() });
  database.setAiThread(thread.id, { threadId: thread.id, ownerId: user.id, createdAt: clock.nowFn(), lastActiveAt: clock.nowFn() });

  const turnPromise = mgr.handleMessageCreate(thread.pushUserMessage(user, 'Duraksama testi', clock.nowFn()));
  await clock.advanceBy(13000);
  await turnPromise;

  const botMsg = thread.messagesList[thread.messagesList.length - 1];
  assert.equal(botMsg.content, 'TEMİZ_YENİ_CEVAP', 'Yarım eski cevapla yeni cevap karışmamalı');
  assert.equal(botMsg.content.includes('YARIM_BOZUK_CEVAP'), false);
  assert.ok(
    botMsg.edits.some((e) => /yeniden üretiliyor/i.test(e.content)),
    'Duraksama sonrası yeniden üretiliyor göstergesi gösterilmeli'
  );

  mgr.shutdown();
});

// =========================================================================
// 4. OTOMATİK YENİDEN DENEME (2/4) + TEK CEVAP + TEKRAR DENE DÜĞMESİ (5 DK, SAHİP)
// =========================================================================

test('4. Tüm modeller başarısız -> yer tutucu + (n/4) otomatik deneme + çift cevap yok + Tekrar Dene (sahip, 5 dk, başarıda kalkar)', async () => {
  resetAiDb();
  const clock = createFakeClock();
  const env = createMockEnv({ clock });
  const kb = new KnowledgeBase();
  const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  let succeedAtCall = 3; // 1. turda 2 model de başarısız, 2. turda (3. çağrı) düzelir!
  let callNum = 0;

  const provider = new ScriptedProvider({
    models,
    streamFn: async (req, onChunk) => {
      callNum += 1;
      if (callNum < succeedAtCall) {
        throw makeHttpErr(503, 'Service Unavailable', { code: 'UNAVAILABLE' });
      }
      const txt = 'Otomatik denemede kurtarılan tek yanıt!';
      if (onChunk) await onChunk(txt, txt);
      return { text: txt, blocked: false, finishReason: 'STOP', usage: { totalTokens: 40 }, toolCalls: [], model: req.model };
    },
  });

  const mgr = new AiManager({
    config: {
      ...config.AI,
      MODEL_CHAIN: models,
      AUTO_RETRY_ROUNDS: 4,
      AUTO_RETRY_TOTAL_SEC: 90,
      HEDGE_AFTER_MS: 0,
      USER_COOLDOWN_SEC: 0,
      RETRY_BUTTON_TTL_MS: 5 * 60 * 1000,
    },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    randomFn: () => 0,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  const owner = env.makeMember('104', { username: 'Ece' });
  const intruder = env.makeMember('105', { username: 'Baska' });
  const thread = env.makeThread();
  database.setAiConsent(owner.id, '1.0', { nowMs: clock.nowFn() });
  database.setAiThread(thread.id, { threadId: thread.id, ownerId: owner.id, createdAt: clock.nowFn(), lastActiveAt: clock.nowFn() });

  // A) 1. tur başarısız -> (2/4) ilerleme -> 2. turda düzelir, TEK bot mesajı!
  const pRecover = mgr.handleMessageCreate(thread.pushUserMessage(owner, 'Kurtarma testi', clock.nowFn()));
  await clock.advanceBy(5000);
  await pRecover;

  const botMsgs = thread.messagesList.filter((m) => m.author.bot);
  assert.equal(botMsgs.length, 1, 'Çift cevap üretilmemeli (tek mesaj düzenlenmeli)');
  assert.equal(botMsgs[0].content, 'Otomatik denemede kurtarılan tek yanıt!');
  assert.ok(
    botMsgs[0].edits.some((e) => /otomatik olarak yeniden deniyorum.*\(2\/4\)/i.test(e.content)),
    '2/4 otomatik deneme ilerlemesi gösterilmiş olmalı'
  );
  assert.equal(mgr.metrics.getSnapshot().autoRetrySuccesses, 1);

  // B) 4 tur boyunca tamamen başarısız -> [🔄 Tekrar Dene] düğmesi
  succeedAtCall = 9999;
  const pFail = mgr.handleMessageCreate(thread.pushUserMessage(owner, 'Tam kesinti testi', clock.nowFn() + 1000));
  await clock.advanceBy(30000);
  await pFail;

  const failMsg = thread.messagesList[thread.messagesList.length - 1];
  assert.match(failMsg.content, /Google'ın yapay zeka servisi/i);
  assert.equal(/yoğunluk/i.test(failMsg.content), false);
  assert.equal(failMsg.components.length, 1);
  const retryCustomId = failMsg.components[0].toJSON().components[0].custom_id;
  assert.ok(retryCustomId.startsWith(`ai_retry:${thread.id}:`));

  // Başka kullanıcı Tekrar Dene'ye basamaz
  const wrongRetry = makeDeferrableInter({
    guild: env.guild,
    member: intruder,
    customId: retryCustomId,
    channel: thread,
    nowFn: clock.nowFn,
  });
  await mgr.handleButton(wrongRetry);
  assert.match(wrongRetry.editReplies[0].content, /yalnızca bu sohbetin sahibi/i);

  // 5 dk + 1 sn geçince süresi dolar
  clock.setNow(clock.nowFn() + 5 * 60 * 1000 + 1000);
  const expiredRetry = makeDeferrableInter({
    guild: env.guild,
    member: owner,
    customId: retryCustomId,
    channel: thread,
    nowFn: clock.nowFn,
  });
  await mgr.handleButton(expiredRetry);
  assert.match(expiredRetry.editReplies[0].content, /süresi doldu/i);

  // Yeni başarısızlık -> 5 dk içinde sahip basar ve sağlayıcı düzelmişse aynı mesaj düzelir, düğme kalkar!
  const pFail2 = mgr.handleMessageCreate(thread.pushUserMessage(owner, 'Tekrar dene başarı testi', clock.nowFn() + 1000));
  await clock.advanceBy(30000);
  await pFail2;
  const failMsg2 = thread.messagesList[thread.messagesList.length - 1];
  const retryId2 = failMsg2.components[0].toJSON().components[0].custom_id;

  succeedAtCall = 0; // Sağlayıcı düzeldi!
  const okRetry = makeDeferrableInter({
    guild: env.guild,
    member: owner,
    customId: retryId2,
    channel: thread,
    nowFn: clock.nowFn,
  });
  await mgr.handleButton(okRetry);
  assert.equal(failMsg2.content, 'Otomatik denemede kurtarılan tek yanıt!');
  assert.equal(failMsg2.components.length, 0, 'Başarılı denemede Tekrar Dene düğmesi kalkmalı');

  mgr.shutdown();
});

// =========================================================================
// 5. HATA SINIFLARI: 429 (KISA/UZUN RETRY-AFTER), 400/401/403/404, SAFETY_BLOCK
// =========================================================================

test('5. Hata sınıfları: 429 kısa/uzun Retry-After, 400/401/403/404 (yoğunluk YOK, Dev uyarısı, 404 çıkarılır), SAFETY_BLOCK', async () => {
  resetAiDb();
  const clock = createFakeClock();
  const env = createMockEnv({ clock });
  const kb = new KnowledgeBase();

  // Sınıflandırıcı birim kontrolleri
  assert.equal(classifyProviderError(makeHttpErr(503, 'UNAVAILABLE')), AI_ERROR_CLASSES.OVERLOADED);
  assert.equal(classifyProviderError(makeHttpErr(429, 'RESOURCE_EXHAUSTED')), AI_ERROR_CLASSES.RATE_LIMITED);
  assert.equal(classifyProviderError(makeHttpErr(400, 'Bad Request')), AI_ERROR_CLASSES.BAD_REQUEST);
  assert.equal(classifyProviderError(makeHttpErr(401, 'Invalid API key')), AI_ERROR_CLASSES.AUTH_OR_CONFIG);
  assert.equal(classifyProviderError(makeHttpErr(403, 'Permission denied')), AI_ERROR_CLASSES.AUTH_OR_CONFIG);
  assert.equal(classifyProviderError(makeHttpErr(404, 'Model not found')), AI_ERROR_CLASSES.AUTH_OR_CONFIG);
  assert.equal(classifyProviderError({ code: 'ECONNRESET', message: 'socket hang up' }), AI_ERROR_CLASSES.NETWORK);
  assert.equal(classifyProviderError({ code: 'TIMEOUT_FIRST_TOKEN' }), AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN);
  assert.equal(classifyProviderError({ code: 'STALLED_STREAM' }), AI_ERROR_CLASSES.STALLED_STREAM);

  // AUTH_OR_CONFIG & BAD_REQUEST mesajlarında ASLA "yoğunluk" yok
  for (const cls of [AI_ERROR_CLASSES.AUTH_OR_CONFIG, AI_ERROR_CLASSES.BAD_REQUEST]) {
    const tr = getUserMessageForError(cls, { lang: 'tr' });
    const en = getUserMessageForError(cls, { lang: 'en' });
    assert.equal(/yoğunluk/i.test(tr), false);
    assert.match(tr, /yapılandırma sorunu/i);
    assert.match(en, /configuration issue/i);
  }

  // A) 429 kısa Retry-After (500ms <= 1 sn) -> bekleyip aynı modelde kazanır
  let mode = '429_short';
  let callsOnM1 = 0;
  const models = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  const provider = new ScriptedProvider({
    models,
    streamFn: async (req, onChunk) => {
      if (mode === '429_short') {
        callsOnM1 += 1;
        if (callsOnM1 === 1) throw makeHttpErr(429, 'Rate limit', { retryAfterMs: 500 });
        if (onChunk) await onChunk('Kısa 429 sonrası OK', 'Kısa 429 sonrası OK');
        return { text: 'Kısa 429 sonrası OK', blocked: false, finishReason: 'STOP', usage: { totalTokens: 10 }, toolCalls: [], model: req.model };
      }
      if (mode === '429_long') {
        throw makeHttpErr(429, 'Rate limit', { retryAfterMs: 120000 });
      }
      if (mode === '404_primary') {
        if (req.model === 'gemini-2.5-flash') throw makeHttpErr(404, 'Model is not found', { code: 'NOT_FOUND' });
        if (onChunk) await onChunk('404 sonrası 2. model', '404 sonrası 2. model');
        return { text: '404 sonrası 2. model', blocked: false, finishReason: 'STOP', usage: { totalTokens: 10 }, toolCalls: [], model: req.model };
      }
      if (mode === '401_auth') {
        throw makeHttpErr(401, 'API key not valid', { code: 'UNAUTHENTICATED' });
      }
      if (mode === '400_bad') {
        throw makeHttpErr(400, 'Invalid payload structure', { code: 'INVALID_ARGUMENT' });
      }
      if (mode === 'safety') {
        return { text: '', blocked: true, blockReason: 'SAFETY', finishReason: 'SAFETY', usage: { totalTokens: 5 }, toolCalls: [], model: req.model };
      }
      return { text: 'OK', blocked: false, finishReason: 'STOP', usage: { totalTokens: 5 }, toolCalls: [], model: req.model };
    },
  });

  const mgr = new AiManager({
    config: {
      ...config.AI,
      MODEL_CHAIN: models,
      AUTO_RETRY_ROUNDS: 1,
      MAX_ROUNDS: 1,
      HEDGE_AFTER_MS: 0,
      USER_COOLDOWN_SEC: 0,
    },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  const user = env.makeMember('106', { username: 'Mert' });
  const thread = env.makeThread();
  database.setAiConsent(user.id, '1.0', { nowMs: clock.nowFn() });
  database.setAiThread(thread.id, { threadId: thread.id, ownerId: user.id, createdAt: clock.nowFn(), lastActiveAt: clock.nowFn() });

  // Kısa 429
  const p429s = mgr.handleMessageCreate(thread.pushUserMessage(user, 'kisa 429', clock.nowFn()));
  await clock.advanceBy(1000);
  await p429s;
  assert.equal(thread.messagesList[thread.messagesList.length - 1].content, 'Kısa 429 sonrası OK');

  // Uzun 429 -> açıkça kullanım sınırı ve kalan dk söyler
  mode = '429_long';
  await mgr.handleMessageCreate(thread.pushUserMessage(user, 'uzun 429', clock.nowFn() + 1000));
  const msg429 = thread.messagesList[thread.messagesList.length - 1].content;
  assert.match(msg429, /Kullanım sınırına ulaşıldı, 2 dk sonra/i);

  // 404 model yok -> zincirden hemen çıkarılır, 2. modelle yanıt verir, Developer uyarısı GİTMEZ (yalnızca 401/403 ve boş zincir uyarır)
  const auditBefore404 = env.auditMessages.length;
  mode = '404_primary';
  await mgr.handleMessageCreate(thread.pushUserMessage(user, '404 testi', clock.nowFn() + 2000));
  assert.equal(thread.messagesList[thread.messagesList.length - 1].content, '404 sonrası 2. model');
  assert.equal(mgr.modelChain.getChain().includes('gemini-2.5-flash'), false, '404 veren model zincirden çıkarılmalı');
  assert.equal(env.auditMessages.length, auditBefore404, '404 için Developer uyarısı yazılmamalı');

  // 401 AUTH_OR_CONFIG -> yoğunluk YOK, yapılandırma mesajı + Developer uyarısı
  mode = '401_auth';
  await mgr.handleMessageCreate(thread.pushUserMessage(user, '401 testi', clock.nowFn() + 3000));
  const msg401 = thread.messagesList[thread.messagesList.length - 1].content;
  assert.match(msg401, /yapılandırma sorunu/i);
  assert.equal(/yoğunluk/i.test(msg401), false);

  // 400 BAD_REQUEST -> yoğunluk YOK, yapılandırma mesajı
  mode = '400_bad';
  await mgr.handleMessageCreate(thread.pushUserMessage(user, '400 testi', clock.nowFn() + 4000));
  const msg400 = thread.messagesList[thread.messagesList.length - 1].content;
  assert.match(msg400, /yapılandırma sorunu/i);

  // SAFETY_BLOCK -> yeniden denenmez ve model sağlığını düşürmez
  mode = 'safety';
  const beforeSafetyCalls = provider.calls.length;
  const healthBefore = mgr.modelChain.getHealthSnapshot().find((h) => h.model === 'gemini-2.5-flash-lite').attempts;
  await mgr.handleMessageCreate(thread.pushUserMessage(user, 'safety testi', clock.nowFn() + 5000));
  assert.equal(provider.calls.length - beforeSafetyCalls, 1, 'SAFETY_BLOCK yeniden denenmemeli');
  const healthAfter = mgr.modelChain.getHealthSnapshot().find((h) => h.model === 'gemini-2.5-flash-lite').attempts;
  assert.equal(healthAfter, healthBefore, 'SAFETY_BLOCK model sağlığına sayılmamalı');

  mgr.shutdown();
});

// =========================================================================
// 6. MODEL BAŞINA DEVRE KESİCİ, YARIM-AÇIK, ÖN RET YOK VE GLOBAL KESİCİ KOD TARAMASI
// =========================================================================

test('6. Model başına devre kesici (yarım-açık, tümü açıkken ön ret YOK), 60 sn sağlıksız-only yoklama ve global kesici kod taraması', async () => {
  const clock = createFakeClock();
  const cfg = {
    MODEL_CHAIN: ['m-fast', 'm-lite'],
    MODEL_BREAKER_THRESHOLD: 3,
    MODEL_BREAKER_OPEN_MS: 20000,
  };
  const mc = new ModelChainManager({ getConfig: () => cfg, nowFn: clock.nowFn, logger: { warn: () => {} } });

  // m-fast 3 kez 503 alırsa yalnızca m-fast OPEN olur, m-lite CLOSED kalır
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.OVERLOADED);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.OVERLOADED);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.OVERLOADED);
  assert.equal(mc.getBreakerState('m-fast'), 'OPEN');
  assert.equal(mc.getBreakerState('m-lite'), 'CLOSED');
  assert.deepEqual(mc.getOrderedCandidates(), ['m-lite', 'm-fast']);

  // Yalnızca sağlıksız modele 1-token yoklama yapılır; sağlıklı m-lite'a ASLA ping atılmaz!
  const probeProv = new ScriptedProvider({ models: cfg.MODEL_CHAIN });
  const probeRes = await mc.probeUnhealthyModels(probeProv);
  assert.deepEqual(probeRes.probed, ['m-fast']);
  assert.equal(probeProv.probeCalls.some((p) => p.model === 'm-lite'), false, 'Sağlıklı modele ping atılmamalı');
  assert.equal(mc.getBreakerState('m-fast'), 'CLOSED', 'Başarılı yoklama sonrası devre kesici kapanmalı');

  // Yarım-açık hızlı deneme (20 sn sonra HALF_OPEN)
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.TIMEOUT_FIRST_TOKEN);
  assert.equal(mc.getBreakerState('m-fast'), 'OPEN');
  clock.setNow(clock.nowFn() + 20001);
  assert.equal(mc.getBreakerState('m-fast'), 'HALF_OPEN');
  mc.recordSuccess('m-fast', { ttftMs: 120 });
  assert.equal(mc.getBreakerState('m-fast'), 'CLOSED');

  // Hiçbir model sağlıklı değilken (her ikisi de OPEN): ÖN RET YOK, en az yakın zamanda hata alan öne gelir!
  clock.setNow(clock.nowFn() + 1000);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.OVERLOADED);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.OVERLOADED);
  mc.recordFailure('m-fast', AI_ERROR_CLASSES.OVERLOADED);
  clock.setNow(clock.nowFn() + 2000);
  mc.recordFailure('m-lite', AI_ERROR_CLASSES.OVERLOADED);
  mc.recordFailure('m-lite', AI_ERROR_CLASSES.OVERLOADED);
  mc.recordFailure('m-lite', AI_ERROR_CLASSES.OVERLOADED);

  assert.equal(mc.getBreakerState('m-fast'), 'OPEN');
  assert.equal(mc.getBreakerState('m-lite'), 'OPEN');
  const allOpenOrder = mc.getOrderedCandidates();
  assert.equal(allOpenOrder.length, 2, 'Tüm modeller açıkken boş liste (ön ret) dönmemeli');
  assert.equal(allOpenOrder[0], 'm-fast', 'En az yakın zamanda hata alan model ilk denenmeli');

  // Kod taraması: eski global devre kesici (circuitOpenUntil / consecutiveProviderErrors) ve "yoğunluk" metni kalmadı!
  const aiCodeFiles = [
    'src/ai/aiManager.js',
    'src/ai/errors.js',
    'src/ai/generate.js',
    'src/ai/modelChain.js',
    'src/ai/metrics.js',
    'src/ai/interactionSafety.js',
    'src/commands/ai.js',
  ];
  for (const rel of aiCodeFiles) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.equal(/\bcircuitOpenUntil\b/.test(src), false, `${rel} içinde eski global circuitOpenUntil kalmamalı`);
    assert.equal(/\bconsecutiveProviderErrors\b/.test(src), false, `${rel} içinde eski consecutiveProviderErrors kalmamalı`);
    assert.equal(/Şu an yoğunluk var|High load right now|High traffic right now/i.test(src), false, `${rel} içinde eski yoğunluk metni kalmamalı`);
    assert.equal(/\bephemeral\s*:\s*true\b/.test(src), false, `${rel} içinde deprecated ephemeral: true kalmamalı`);
  }
});

// =========================================================================
// 7. MODEL KEŞFİ: KARARLI ÖNDE, ÖNİZLEME SONDA, ALLOW REGEX, DEPRECATED VE ÖNBELLEK
// =========================================================================

test('7. Model keşfi: kararlı (GA) önde, önizleme sonda, allow-regex dışı/deprecated elenir, keşif hatasında önbellek korunur', async () => {
  resetAiDb();
  const clock = createFakeClock();

  const rawList = [
    { name: 'models/gemini-3.0-flash-preview', supportedGenerationMethods: ['generateContent'], deprecated: false },
    { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'], deprecated: false }, // pahalı/Pro -> elenir!
    { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'], deprecated: false },
    { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'], deprecated: false },
    { name: 'models/gemini-1.5-flash', supportedGenerationMethods: ['generateContent'], deprecated: true }, // deprecated -> elenir!
    { name: 'models/gemini-2.0-flash-exp', supportedGenerationMethods: ['generateContent'], deprecated: false },
    { name: 'models/gemini-3.1-flash-image-preview', supportedGenerationMethods: ['generateContent'], deprecated: false }, // görsel -> elenir!
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'], deprecated: false }, // generateContent yok -> elenir!
  ];

  // A) Birincil özel seçim yok -> GA Flash -> GA Flash-Lite -> preview'lar
  const ranked1 = rankDiscoveredModels(rawList, {
    primaryModel: null,
    primaryIsExplicit: false,
    previewLast: true,
  });
  assert.equal(ranked1[0], 'gemini-2.5-flash', 'Kararlı en yeni Flash ilk sırada olmalı');
  assert.equal(ranked1[1], 'gemini-2.5-flash-lite', 'Kararlı Flash-Lite ikinci sırada olmalı');
  assert.equal(ranked1.includes('gemini-2.5-pro'), false, 'Allow regex dışı Pro model elenmeli');
  assert.equal(ranked1.includes('gemini-1.5-flash'), false, 'Deprecated model elenmeli');
  assert.equal(ranked1.includes('gemini-3.1-flash-image-preview'), false, 'Görsel modeli elenmeli');
  assert.equal(ranked1.includes('text-embedding-004'), false, 'generateContent desteklemeyen elenmeli');
  assert.ok(ranked1.indexOf('gemini-3.0-flash-preview') > ranked1.indexOf('gemini-2.5-flash-lite'), 'Önizleme sonda olmalı');

  // B) Kullanıcı önizleme modelini açıkça birincil seçerse başta kalır
  const ranked2 = rankDiscoveredModels(rawList, {
    primaryModel: 'gemini-3.0-flash-preview',
    primaryIsExplicit: true,
    previewLast: true,
  });
  assert.equal(ranked2[0], 'gemini-3.0-flash-preview');
  assert.equal(ranked2[1], 'gemini-2.5-flash');

  // C) Keşif başarısını kalıcı DB önbelleğine yazar; keşif hatasında önbellek korunur
  const mc1 = new ModelChainManager({
    db: database,
    getConfig: () => ({ ...config.AI, CHAT_MODEL: 'gemini-2.5-flash', CHAT_MODEL_EXPLICIT: true, MODEL_CHAIN: [] }),
    nowFn: clock.nowFn,
    logger: { warn: () => {} },
  });
  await mc1.discover(new ScriptedProvider({ listModelsFn: async () => rawList }));
  assert.equal(mc1.getChain()[0], 'gemini-2.5-flash');
  assert.ok(database.getAiModelChainCache().models.includes('gemini-2.5-flash'));

  // Yeniden başlatmada listModels hata verirse kalıcı önbellekteki zincir korunur
  database.save();
  database.init();
  const mc2 = new ModelChainManager({
    db: database,
    getConfig: () => ({ ...config.AI, CHAT_MODEL: '', FALLBACK_MODEL: '', MODEL_CHAIN: [] }),
    nowFn: clock.nowFn,
    logger: { warn: () => {} },
  });
  const failDisc = await mc2.discover(
    new ScriptedProvider({
      listModelsFn: async () => {
        throw makeHttpErr(503, 'Down');
      },
    })
  );
  assert.equal(failDisc.ok, false);
  assert.ok(mc2.getChain().includes('gemini-2.5-flash'), 'Keşif hatasında kalıcı önbellekteki zincir korunmalı');
});

// =========================================================================
// 8. HIZ AYARLARI: THINKING, 400 ÖNBELLEK, BAĞLAM/KB SINIRLARI VE SABİT-ÖNCE İSTEM
// =========================================================================

test('8. Hız: thinking çevirisi + desteklemeyende 400 önbelleği, bağlam/KB sınırları ve sabit-önce istem düzeni', async () => {
  // A) buildThinkingConfig çevirileri
  assert.deepEqual(buildThinkingConfig('gemini-2.5-flash', 'off'), { thinkingBudget: 0 });
  assert.deepEqual(buildThinkingConfig('gemini-2.5-flash', 'low'), { thinkingBudget: 512 });
  assert.equal(buildThinkingConfig('gemini-2.5-flash', 'default'), null);
  assert.deepEqual(buildThinkingConfig('gemini-3.8-flash', 'off'), { thinkingLevel: 'MINIMAL' });
  assert.deepEqual(buildThinkingConfig('gemini-3.8-flash', 'low'), { thinkingLevel: 'LOW' });
  assert.equal(buildThinkingConfig('gemini-2.0-flash', 'off'), null, '2.0 ailesinde thinkingConfig gönderilmemeli');

  // B) 400 thinkingConfig hatasında bir kez kapatıp önbelleğe alır ve kullanıcıya hata yansıtmadan tekrar dener
  const sentBodies = [];
  const fakeFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentBodies.push(body);
    if (body.generationConfig?.thinkingConfig) {
      return {
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'Unknown field thinkingConfig' } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Thinking olmadan OK' }] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      }),
    };
  };

  const gp = new GeminiProvider({ apiKey: 'AIzaTestThinkingKey1234567890', fetchImpl: fakeFetch, thinkingMode: 'off' });
  const r1 = await gp.generate({ model: 'gemini-2.5-flash-custom', messages: [{ role: 'user', text: 'hi' }] });
  assert.equal(r1.text, 'Thinking olmadan OK');
  assert.equal(sentBodies.length, 2, 'İlk 400 sonrası thinkingConfig olmadan tekrar denemeli');
  assert.ok(sentBodies[0].generationConfig.thinkingConfig);
  assert.equal(sentBodies[1].generationConfig.thinkingConfig, undefined);

  // Sonraki çağrıda önbellekten dolayı artık hiç göndermez (1 çağrıda biter)
  const r2 = await gp.generate({ model: 'gemini-2.5-flash-custom', messages: [{ role: 'user', text: 'hi2' }] });
  assert.equal(r2.text, 'Thinking olmadan OK');
  assert.equal(sentBodies.length, 3);
  assert.equal(sentBodies[2].generationConfig.thinkingConfig, undefined);

  // C) Bağlam ve KB varsayılan sınırları + sabit-önce istem düzeni
  assert.equal(config.AI.CONTEXT_CHAR_BUDGET, 20000);
  assert.equal(config.AI.CONTEXT_MESSAGES, 16);
  assert.equal(config.AI.KB_TOP_K, 3);
  assert.equal(config.AI.KB_MAX_CHARS, 4500);
  assert.equal(config.AI.MAX_OUTPUT_TOKENS, 1100);

  const kb = new KnowledgeBase();
  kb.load();
  const mgr = new AiManager({ db: database, knowledgeBase: kb, logger: { log: () => {}, warn: () => {}, error: () => {} } });

  const built = mgr.buildSystemPromptSections({
    cleanInput: 'Kayıt nasıl olunur ve özel oda saat kaçta silinir?',
    rolesBlock: '<kullanıcı_rolleri>\n- Üye\n</kullanıcı_rolleri>',
    inputAnalysis: { needsExtraReminder: true, reasons: ['TEST'] },
  });
  assert.ok(built.kbResult.chunks.length <= 3, 'KB en çok 3 parça dönmeli');
  const kbChars = built.kbResult.chunks.reduce((s, c) => s + c.text.length, 0);
  assert.ok(kbChars <= 4500, 'KB toplamı <= 4500 karakter olmalı');

  const idxBase = built.finalSystemPrompt.indexOf('# PİYADE AI SİSTEM TALİMATI');
  const idxCore = built.finalSystemPrompt.indexOf('<cekirdek_bilgi>\n');
  const idxKb = built.finalSystemPrompt.lastIndexOf('<bilgi>\n');
  const idxRoles = built.finalSystemPrompt.lastIndexOf('<kullanıcı_rolleri>\n');
  const idxRem = built.finalSystemPrompt.lastIndexOf('[GÜVENLİK HATIRLATMASI]\n');
  assert.ok(idxBase >= 0 && idxBase < idxCore && idxCore < idxKb && idxKb < idxRoles && idxRoles < idxRem, 'Sabit kısımlar kesinlikle en başta, değişen kısımlar sonra olmalı');

  // Bağlam en az son 6 mesajı korur ve 16 mesaj / 20000 karakter sınırını uygular
  const env = createMockEnv();
  const thread = env.makeThread();
  const u = env.makeMember('108', { username: 'Veli' });
  for (let i = 0; i < 25; i++) {
    thread.pushUserMessage(u, `Mesaj ${i}: ` + 'x'.repeat(2500), 1000 + i * 10);
  }
  const ctx = await mgr.buildThreadContext(thread, u.id, 'bot_res_999', null, 'Son soru', config.AI);
  assert.ok(ctx.length >= 6 && ctx.length <= 16, `Bağlam 6..16 arasında olmalı (bulunan: ${ctx.length})`);
  mgr.shutdown();
});

// =========================================================================
// 9. KUYRUK, ZAMAN AŞIMI KİLİT BIRAKMA, NEW_MESSAGE_CANCELS_PENDING VE BUTON İPTALİ
// =========================================================================

test('9. Kuyruk: takılı üretim zaman aşımında kilit bırakır, yeni mesaj sıraya girer / iptal eder, Yeni Konu/Bitir aktif üretimi iptal eder', async () => {
  resetAiDb();
  const clock = createFakeClock();
  const env = createMockEnv({ clock });
  const kb = new KnowledgeBase();
  const models = ['gemini-2.5-flash'];
  const abortEvents = [];
  let hangMode = true;

  const provider = new ScriptedProvider({
    models,
    streamFn: (req, onChunk) =>
      new Promise((resolve, reject) => {
        const lastUserText = req.messages[req.messages.length - 1]?.text || '';
        req.signal?.addEventListener('abort', () => {
          abortEvents.push(lastUserText);
          const e = new Error('ABORTED');
          e.code = req.signal.reason?.message || 'ABORTED';
          reject(e);
        });
        if (hangMode && lastUserText.includes('TAKIL')) {
          return; // Asla yanıt vermez
        }
        clock.setTimeoutFn(async () => {
          if (req.signal?.aborted) return;
          const out = `CEVAP:${lastUserText}`;
          if (onChunk) await onChunk(out, out);
          resolve({ text: out, blocked: false, finishReason: 'STOP', usage: { totalTokens: 20 }, toolCalls: [], model: req.model });
        }, 500);
      }),
  });

  const mgr = new AiManager({
    config: {
      ...config.AI,
      MODEL_CHAIN: models,
      FIRST_TOKEN_TIMEOUT_MS: 3000,
      TOTAL_TIMEOUT_MS: 5000,
      AUTO_RETRY_TOTAL_SEC: 5,
      AUTO_RETRY_ROUNDS: 1,
      HEDGE_AFTER_MS: 0,
      USER_COOLDOWN_SEC: 0,
      NEW_MESSAGE_CANCELS_PENDING: false,
    },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  const user = env.makeMember('109', { username: 'Selin' });
  const thread = env.makeThread();
  database.setAiConsent(user.id, '1.0', { nowMs: clock.nowFn() });
  database.setAiThread(thread.id, { threadId: thread.id, ownerId: user.id, createdAt: clock.nowFn(), lastActiveAt: clock.nowFn() });

  // A) Takılı üretim zaman aşımında kesin iptal olur ve threadProcessing kilidini bırakır; sıradaki mesaj notla sıraya girer ve çalışır!
  const pFirst = mgr.handleMessageCreate(thread.pushUserMessage(user, 'TAKIL_1', clock.nowFn()));
  await clock.advanceBy(200);
  assert.equal(mgr.threadProcessing.has(thread.id), true);

  // Varsayılan (NEW_MESSAGE_CANCELS_PENDING=false): yeni mesaj sıraya girer ve not gösterir
  await mgr.handleMessageCreate(thread.pushUserMessage(user, 'SIRADAKI_MESAJ', clock.nowFn() + 200));
  assert.ok(
    thread.messagesList.some((m) => /Önceki mesajına cevap vermeyi bitirince yenisine bakacağım/i.test(m.content)),
    'Sıraya girme notu gösterilmeli'
  );

  // Zaman aşımı dolunca ilk istek kesin bırakılır ve SIRADAKI_MESAJ işlenir
  await clock.advanceBy(6000);
  await pFirst;
  assert.equal(mgr.threadProcessing.has(thread.id), false, 'Kilit kesinlikle bırakılmış olmalı');
  assert.ok(thread.messagesList.some((m) => m.content === 'CEVAP:SIRADAKI_MESAJ'));

  // B) NEW_MESSAGE_CANCELS_PENDING = true -> yeni mesaj bekleyen/süren eskiyi hemen iptal edip yenisini işler
  mgr.customConfig = { ...mgr.customConfig, NEW_MESSAGE_CANCELS_PENDING: true };
  const pOld = mgr.handleMessageCreate(thread.pushUserMessage(user, 'TAKIL_ESKI', clock.nowFn() + 7000));
  await clock.advanceBy(200);
  await mgr.handleMessageCreate(thread.pushUserMessage(user, 'YENI_ONCELIKLI', clock.nowFn() + 7200));
  await clock.advanceBy(1000);
  await pOld;
  assert.ok(abortEvents.includes('TAKIL_ESKI'), 'Eski takılı istek iptal edilmiş olmalı');
  assert.ok(thread.messagesList.some((m) => m.content === 'CEVAP:YENI_ONCELIKLI'));

  // C) Yeni Konu (ai_reset) butonu üretim sürerken aktif üretimi hemen iptal eder
  const pReset = mgr.handleMessageCreate(thread.pushUserMessage(user, 'TAKIL_RESET', clock.nowFn() + 9000));
  await clock.advanceBy(200);
  const resetInter = makeDeferrableInter({ guild: env.guild, member: user, customId: `ai_reset:${thread.id}`, channel: thread, nowFn: clock.nowFn });
  await mgr.handleButton(resetInter);
  await clock.advanceBy(100);
  await pReset;
  assert.ok(abortEvents.includes('TAKIL_RESET'), 'Yeni Konu butonu aktif üretimi iptal etmeli');

  // D) Sohbeti Bitir (ai_end_ok) butonu üretim sürerken aktif üretimi hemen iptal eder
  const pEnd = mgr.handleMessageCreate(thread.pushUserMessage(user, 'TAKIL_BITIR', clock.nowFn() + 10000));
  await clock.advanceBy(200);
  const endInter = makeDeferrableInter({ guild: env.guild, member: user, customId: `ai_end_ok:${thread.id}`, channel: thread, nowFn: clock.nowFn });
  await mgr.handleButton(endInter);
  await clock.advanceBy(100);
  await pEnd;
  assert.ok(abortEvents.includes('TAKIL_BITIR'), 'Sohbeti Bitir butonu aktif üretimi iptal etmeli');

  mgr.shutdown();
});

// =========================================================================
// 10. DISCORD ETKİLEŞİM (10062/40060/10008): <= 1.5 SN DEFER & SESSİZ YUTMA
// =========================================================================

test('10. Tüm Piyade AI işleyicileri yapay gecikmede bile < 1.5 sn içinde defer eder ve 10062/40060/10008 sessizce yutulur', async () => {
  resetAiDb();
  const clock = createFakeClock();
  // Ağ çağrılarına 2500 ms yapay gecikme koy (defer olmadan 10062 olurdu!)
  const env = createMockEnv({ slowThreadCreateMs: 2500, slowChannelFetchMs: 2500, clock });
  const kb = new KnowledgeBase();
  const provider = new ScriptedProvider({ models: ['gemini-2.5-flash'] });

  const mgr = new AiManager({
    config: { ...config.AI, REPORT_CHANNEL_ID: env.reportChannel.id },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  const user = env.makeMember('110', { username: 'Emre' });
  const dev = env.makeMember('111', { username: 'Dev', developer: true });
  database.setAiConsent(user.id, '1.0', { nowMs: clock.nowFn() });

  // A) ai_start (2500ms thread.create gecikmesi varken deferReply t=0ms'de çağrılır!)
  const startInter = makeDeferrableInter({ guild: env.guild, member: user, customId: 'ai_start', nowFn: clock.nowFn });
  const pStart = mgr.handleButton(startInter);
  await clock.advanceBy(100);
  assert.equal(startInter.deferred, true, 'ai_start ilk await\'ten önce deferReply yapmalı');
  assert.ok(startInter.deferAtMs < 1500, `ai_start defer < 1500ms olmalıydı (${startInter.deferAtMs}ms)`);
  await clock.advanceBy(3000);
  await pStart;
  assert.equal(startInter.editReplies.length >= 1, true);

  const thread = Array.from(env.guild.channels.cache.values()).find((c) => c.type === ChannelType.PrivateThread);

  // B) ai_info, ai_reset, ai_end, ai_report, ai_report_ok, ai_end_no hepsi < 1500ms içinde defer eder
  const quickCases = [
    { cid: 'ai_info', expectedDefer: 'deferReply' },
    { cid: `ai_reset:${thread.id}`, expectedDefer: 'deferReply' },
    { cid: `ai_end:${thread.id}`, expectedDefer: 'deferReply' },
    { cid: `ai_end_no:${thread.id}`, expectedDefer: 'deferUpdate' },
    { cid: `ai_report:${thread.id}`, expectedDefer: 'deferReply' },
    { cid: `ai_report_ok:${thread.id}`, expectedDefer: 'deferUpdate' },
  ];
  for (const qc of quickCases) {
    const inter = makeDeferrableInter({ guild: env.guild, member: user, customId: qc.cid, channel: thread, nowFn: clock.nowFn });
    const p = mgr.handleButton(inter);
    await clock.advanceBy(100);
    assert.equal(inter.deferred, true, `${qc.cid} defer edilmeli`);
    assert.equal(inter.deferType, qc.expectedDefer, `${qc.cid} ${qc.expectedDefer} çağırmalı`);
    assert.ok(inter.deferAtMs < 1500);
    await clock.advanceBy(3000);
    await p;
  }

  // C) /ai durum & /ai ac < 1500ms içinde deferReply çağırır
  const slashInter = makeDeferrableInter({ guild: env.guild, member: dev, subcommand: 'durum', nowFn: clock.nowFn });
  await aiCommand.execute(slashInter, { aiManager: mgr, db: database });
  assert.equal(slashInter.deferred, true);
  assert.ok(slashInter.deferAtMs < 1500);

  // D) 10062, 40060 ve 10008 hataları sessizce yutulur — ASLA Yakalanmamış Exception oluşmaz!
  for (const code of [10062, 40060, 10008]) {
    const discordErr = new Error(`DiscordAPIError[${code}]`);
    discordErr.code = code;

    const badDeferInter = makeDeferrableInter({ guild: env.guild, member: user, customId: 'ai_info', throwOnDefer: discordErr, throwOnRespond: discordErr });
    await assert.doesNotReject(() => mgr.handleButton(badDeferInter));

    const directDefer = await safeDeferReply(badDeferInter, { metrics: mgr.metrics });
    assert.equal(directDefer.swallowed, true);
    const directUpd = await safeDeferUpdate(badDeferInter, { metrics: mgr.metrics });
    assert.equal(directUpd.swallowed, true);
    const directResp = await safeRespond(badDeferInter, { content: 'test', flags: MessageFlags.Ephemeral }, { metrics: mgr.metrics });
    assert.equal(directResp.swallowed, true);
  }
  const ie = mgr.metrics.getSnapshot().interactionErrors;
  assert.ok(ie[10062] >= 1 && ie[40060] >= 1 && ie[10008] >= 1, 'Yutulan hatalar kimliksiz sayaçlara yazılmalı');

  mgr.shutdown();
});

// =========================================================================
// 11. TELEMETRİ, P50/P95, /ai durum, ANAHTAR AYRIMI UYARISI VE KÜFÜR FİLTRESİ BÜTÜNLÜĞÜ
// =========================================================================

test('11. Telemetri (p50/p95, saatlik özet), /ai durum (<=2000, kimlik/içerik yok, anahtar ayrımı uyarısı) ve küfür filtresi değişmedi', async () => {
  resetAiDb();
  const clock = createFakeClock();
  const env = createMockEnv({ clock });
  const kb = new KnowledgeBase();

  // p50 / p95 hesabı
  assert.equal(computePercentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 50), 500);
  assert.equal(computePercentile([100, 200, 300, 400, 500, 600, 700, 800, 900, 1000], 95), 1000);

  // Aynı anahtar (GEMINI_API_KEY paylaşımı) uyarısı
  const sharedEnv = { GEMINI_API_KEY: 'AIzaSharedDummyKeyForTest1234567890' };
  const sepShared = config.getAiKeySeparationStatus(sharedEnv);
  assert.equal(sepShared.sharedWithProfanity, true);
  assert.match(sepShared.warningTr, /Aynı anahtar\/proje kotayı paylaşır/);

  const sepSeparate = config.getAiKeySeparationStatus({
    AI_CHAT_API_KEY: 'AIzaSeparateChatKey1234567890',
    GEMINI_API_KEY: 'AIzaSeparateFilterKey0987654321',
  });
  assert.equal(sepSeparate.sharedWithProfanity, false);

  const provider = new ScriptedProvider({ models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'] });
  const mgr = new AiManager({
    config: { ...config.AI, MODEL_CHAIN: ['gemini-2.5-flash', 'gemini-2.5-flash-lite'] },
    db: database,
    knowledgeBase: kb,
    roleReader: new RoleReader({ nowFn: clock.nowFn, knowledgeBase: kb }),
    provider,
    envObj: sharedEnv,
    nowFn: clock.nowFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });
  await mgr.initForGuild(env.guild, env.guild.client);

  // Örnek kimliksiz telemetri verisi üret
  mgr.metrics.recordAttempt({ model: 'gemini-2.5-flash', ok: true });
  mgr.metrics.recordAttempt({ model: 'gemini-2.5-flash', ok: false, errorClass: AI_ERROR_CLASSES.OVERLOADED });
  mgr.metrics.recordFailover();
  mgr.metrics.recordHedge({ backupWon: true });
  mgr.metrics.recordAutoRetryResult({ ok: true });
  mgr.metrics.recordRequestOutcome({ ok: true, ttftMs: 420, totalMs: 1200 });
  mgr.metrics.recordRequestOutcome({
    ok: false,
    userVisibleError: true,
    errorClass: AI_ERROR_CLASSES.OVERLOADED,
    chainSummary: 'gemini-2.5-flash:OVERLOADED -> gemini-2.5-flash-lite:OVERLOADED',
  });

  const hourlyLine = mgr.metrics.formatHourlySummary();
  assert.match(
    hourlyLine,
    /^\[PİYADE AI\] son 1 saat: istek=2 başarı=50% failover=1 hedge=1\(kazanan: yedek 1\) otoRetry=1\(başarı 1\) kullanıcıya-görünen-hata=1 \| p50=420ms p95=420ms \| modeller: gemini-2\.5-flash: ok=1 503=1 timeout=0$/
  );

  // /ai durum çıktısı <= 2000 karakter, anahtar değerini ve kullanıcı kimliğini ASLA sızdırmaz
  const dev = env.makeMember('112', { username: 'DeveloperUser', developer: true });
  const durumInter = makeDeferrableInter({ guild: env.guild, member: dev, subcommand: 'durum', nowFn: clock.nowFn });
  await aiCommand.execute(durumInter, { aiManager: mgr, db: database });
  const statusText = durumInter.editReplies[0].content;
  assert.ok(statusText.length <= 2000);
  assert.match(statusText, /Model Zinciri ve Sağlık/);
  assert.match(statusText, /p50=/);
  assert.match(statusText, /AYNI anahtar\/proje/);
  assert.match(statusText, /OVERLOADED/);
  assert.equal(statusText.includes('AIzaSharedDummyKeyForTest'), false, 'API anahtar değeri ASLA sızmamalı');

  // Küfür filtresi davranışı değişmedi (yerel tespit ve serbest kelimeler aynen çalışır)
  assert.ok(profanityFilter.detectLocal('siktir git')?.flagged === true);
  assert.equal(profanityFilter.detectLocal('amk selam nasılsın'), null);

  mgr.shutdown();
});
