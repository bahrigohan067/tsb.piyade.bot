/**
 * YouTube Video Duyurusu Test Paketi (tests/youtubeIntegration.test.js)
 * Gerçek YouTube veya Discord'a İSTEK ATILMAZ: sahte fetch (RSS/HEAD/API), sahte Discord ve sahte saat kullanılır.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Collection } = require('discord.js');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tsb-youtube-test-'));
process.env.DATA_DIR = tempRoot;
process.env.API_SECRET = 'test-secret';

const rootConfig = require('../config');
const { YOUTUBE } = require('../config/integrations.config');
const database = require('../src/utils/database');
const rss = require('../src/integrations/youtube/rss');
const { TEMPLATES, chooseTemplateIndex } = require('../src/integrations/youtube/templates');
const { cleanTitle, cleanExcerpt, resolveEmojis, buildAnnouncementPayload } = require('../src/integrations/youtube/format');
const { createYoutubeService } = require('../src/integrations/youtube');
const entegrasyonCmd = require('../src/commands/entegrasyon');

test.after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {}
});

const CHANNEL_UC = 'UC-EPl_1ZtyhpGoseS404sPw';
const API_KEY = 'AIza_SUPER_SECRET_API_KEY_123';
const T0 = Date.parse('2026-12-12T12:00:00Z');
const vid = (n) => `video${String(n).padStart(6, '0')}`; // 11 karakter

// ---------------------------------------------------------------- yardımcılar
const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function feedXml(entries, { channelId = CHANNEL_UC, name = 'Piyade World', headerNoUC = true } = {}) {
  const hid = headerNoUC ? channelId.slice(2) : channelId;
  const items = entries
    .map(
      (e) => `<entry>
  <id>yt:video:${e.id}</id>
  <yt:videoId>${e.id}</yt:videoId>
  <yt:channelId>${channelId}</yt:channelId>
  <title>${escXml(e.title || 'Başlık')}</title>
  <link rel="alternate" href="https://www.youtube.com/watch?v=${e.id}"/>
  <author><name>${name}</name><uri>https://www.youtube.com/channel/${channelId}</uri></author>
  <published>${e.published}</published>
  <updated>${e.published}</updated>
  <media:group>
    <media:title>${escXml(e.title || 'Başlık')}</media:title>
    <media:thumbnail url="https://i2.ytimg.com/vi/${e.id}/hqdefault.jpg" width="480" height="360"/>
    <media:description>${e.cdata ? `<![CDATA[${e.desc}]]>` : escXml(e.desc || '')}</media:description>
  </media:group>
</entry>`
    )
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <link rel="self" href="http://www.youtube.com/feeds/videos.xml?channel_id=${channelId}"/>
 <id>yt:channel:${hid}</id>
 <yt:channelId>${hid}</yt:channelId>
 <title>${name}</title>
 <author><name>${name}</name><uri>https://www.youtube.com/channel/${channelId}</uri></author>
 <published>2026-07-03T19:59:33+00:00</published>
 ${items}
</feed>`;
}

const iso = (ms) => new Date(ms).toISOString();
const hoursAgo = (h, base = T0) => iso(base - h * 3600 * 1000);

/** Sahte fetch: RSS, Shorts HEAD, küçük resim HEAD, Data API ve @handle sayfası */
function createMockFetch(ctx) {
  ctx.requests = [];
  ctx.feed = { status: 200, body: feedXml([]) };
  ctx.shorts = {}; // id -> 200 | 303 | 'throw'
  ctx.maxres = 200;
  ctx.api = null; // { status, body }
  ctx.page = { status: 200, body: `<link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL_UC}">` };
  const mk = (status, body = '', headers = {}) => ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
    text: async () => body,
    json: async () => JSON.parse(body || '{}'),
  });
  const fn = async (url, init = {}) => {
    ctx.requests.push({ url: String(url), method: init.method || 'GET', redirect: init.redirect });
    const u = String(url);
    if (u.includes('/feeds/videos.xml')) return mk(ctx.feed.status, ctx.feed.body, ctx.feed.headers || {});
    if (u.includes('/shorts/')) {
      const id = u.split('/shorts/')[1];
      const v = ctx.shorts[id];
      if (v === 'throw') throw new Error('ağ hatası');
      return mk(v === undefined ? 303 : v);
    }
    if (u.includes('i.ytimg.com') && u.includes('maxresdefault')) return mk(ctx.maxres);
    if (u.includes('googleapis.com/youtube/v3/videos')) {
      if (!ctx.api) return mk(404);
      return mk(ctx.api.status, ctx.api.body);
    }
    if (u.includes('youtube.com/@')) return mk(ctx.page.status, ctx.page.body);
    return mk(404);
  };
  return fn;
}

function createMockGuild({ sendErrors = [], emojis = null, withChannel = true } = {}) {
  const sent = [];
  const alerts = [];
  const mkChannel = (id, bucket, errs) => ({
    id,
    permissionsFor: () => ({ has: () => true }),
    send: async (payload) => {
      if (errs && errs.length) {
        const e = errs.shift();
        if (e) {
          const err = new Error('mock');
          Object.assign(err, e);
          throw err;
        }
      }
      const m = { id: `m_${bucket.length + 1}`, ...payload };
      bucket.push(m);
      return m;
    },
  });
  const channels = new Collection();
  if (withChannel) channels.set('9000', mkChannel('9000', sent, sendErrors));
  channels.set('9001', mkChannel('9001', alerts, null));
  const emojiCache = new Collection();
  const list = emojis || [
    { id: '1581059525023371497', name: '881969youtube', animated: false },
    { id: '1581062566426181814', name: 'Gemini_Generated_Image_aa1vj7aa1', animated: false },
  ];
  for (const e of list) emojiCache.set(e.id, e);
  return {
    sent,
    alerts,
    guild: {
      id: rootConfig.GUILD_ID,
      channels: { cache: channels, fetch: async (id) => channels.get(String(id)) || null },
      emojis: { cache: emojiCache },
      members: { me: { id: 'BOT' } },
    },
  };
}

function createMemDb() {
  const db = {
    saves: 0,
    state: database._normalizeYoutubeState(null),
    getYoutubeState() {
      return this.state;
    },
    setYoutubeState(s) {
      this.state = database._normalizeYoutubeState(s);
      return this.state;
    },
    save() {
      this.saves += 1;
    },
    restart() {
      const n = createMemDb();
      n.state = database._normalizeYoutubeState(JSON.parse(JSON.stringify(this.state)));
      return n;
    },
  };
  return db;
}

function makeService({ ctx, db = createMemDb(), guild, clock, cfg = {}, env = {}, logger = null }) {
  const logs = [];
  const lg = logger || { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)) };
  const svc = createYoutubeService({
    config: { ...YOUTUBE, DISCORD_CHANNEL_ID: '9000', ALERT_CHANNEL_ID: '9001', ...cfg },
    envObj: env,
    db,
    fetchImpl: createMockFetch(ctx),
    nowFn: () => clock.now,
    logger: lg,
  });
  svc._guild = guild;
  svc.logs = logs;
  return svc;
}

// =============================================================== 1. RSS AYRIŞTIRMA
test('1. RSS ayrıştırma: normal, boş, bozuk, çok giriş, özel karakter/emoji, CDATA, ters sıralı', () => {
  const normal = rss.parseFeed(
    feedXml([{ id: vid(1), title: 'Merhaba & "Dünya" <3 🎮', published: hoursAgo(1), desc: 'Açıklama &amp; ek' }])
  );
  assert.equal(normal.channelName, 'Piyade World');
  assert.equal(normal.channelId, CHANNEL_UC); // başlıkta UC öneksiz gelse de normalize edilir
  assert.equal(normal.entries.length, 1);
  assert.equal(normal.entries[0].title, 'Merhaba & "Dünya" <3 🎮');
  assert.equal(normal.entries[0].url, `https://www.youtube.com/watch?v=${vid(1)}`);
  assert.match(normal.entries[0].thumbnail, /ytimg\.com/);

  // Boş besleme geçerlidir
  assert.deepEqual(rss.parseFeed(feedXml([])).entries, []);

  // Bozuk / boş yanıt reddedilir
  assert.throws(() => rss.parseFeed(''), (e) => e.code === 'RSS_INVALID');
  assert.throws(() => rss.parseFeed('<html>hata</html>'), (e) => e.code === 'RSS_INVALID');

  // Geçersiz videoId'li giriş atlanır
  const withBad = rss.parseFeed(feedXml([{ id: 'kisa', published: hoursAgo(1) }, { id: vid(2), published: hoursAgo(1) }]));
  assert.equal(withBad.entries.length, 1);

  // CDATA içindeki varlıklar çözülmez, dışındakiler çözülür
  const cd = rss.parseFeed(feedXml([{ id: vid(3), published: hoursAgo(1), desc: 'Link &amp; <b>kalın</b>', cdata: true }]));
  assert.equal(cd.entries[0].description, 'Link &amp; <b>kalın</b>');
  assert.equal(rss.decodeXmlText('a &amp;lt; b &#x1F600; &#65; &#0; &#xD800;'), 'a &lt; b 😀 A  ');

  // Çok giriş + ters sıralı (eski -> yeni verilse de yeniden eskiye döner)
  const many = rss.parseFeed(
    feedXml([
      { id: vid(10), published: hoursAgo(30) },
      { id: vid(11), published: hoursAgo(20) },
      { id: vid(12), published: hoursAgo(10) },
    ])
  );
  assert.deepEqual(
    many.entries.map((e) => e.videoId),
    [vid(12), vid(11), vid(10)]
  );
});

test('1b. Kanal sayfasından kimlik, süre ve ISO ayrıştırma', () => {
  assert.equal(rss.parseChannelIdFromPage(`<link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL_UC}">`), CHANNEL_UC);
  assert.equal(rss.parseChannelIdFromPage('<html></html>'), null);
  assert.equal(rss.parseIsoDuration('PT1H2M3S'), 3723);
  assert.equal(rss.formatDuration(3723), '1:02:03');
  assert.equal(rss.formatDuration(65), '1:05');
});

// =============================================================== 2. İLK KURULUM, YENİ VİDEO, YAŞ, DEDUPE, LİMİT
test('2. İlk kurulum tabanı: eski videolar duyurulmaz; sonraki yeni video duyurulur; MAX_AGE; dedupe; poll başı limit', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const { guild, sent } = createMockGuild();
  const svc = makeService({ ctx, guild, clock });

  ctx.feed.body = feedXml([
    { id: vid(1), title: 'Eski 1', published: hoursAgo(2) },
    { id: vid(2), title: 'Eski 2', published: hoursAgo(5) },
  ]);
  const first = await svc.pollOnce({ manual: true });
  assert.equal(first.firstRun, true);
  assert.equal(first.baselined, 2);
  assert.equal(sent.length, 0);
  assert.ok(svc.state.initializedAt);

  // Yeni video -> duyurulur
  clock.now += 3 * 60 * 1000;
  ctx.feed.body = feedXml([
    { id: vid(3), title: 'Yepyeni Video', published: iso(clock.now - 60_000), desc: 'kısa açıklama' },
    { id: vid(1), title: 'Eski 1', published: hoursAgo(2) },
  ]);
  const r2 = await svc.pollOnce({ manual: true });
  assert.equal(r2.newVideos, 1);
  assert.equal(sent.length, 1);
  assert.equal(svc.state.seen[vid(3)].announced, true);
  assert.equal(svc.state.lastAnnounced.videoId, vid(3));

  // Dedupe: başlık değişse de tekrar duyurulmaz
  clock.now += 3 * 60 * 1000;
  ctx.feed.body = feedXml([{ id: vid(3), title: 'BAŞLIK DEĞİŞTİ', published: iso(clock.now - 400_000) }]);
  await svc.pollOnce({ manual: true });
  assert.equal(sent.length, 1);

  // MAX_AGE_HOURS: 80 saatlik video asla duyurulmaz (ve görülmüş işaretlenir)
  ctx.feed.body = feedXml([{ id: vid(4), title: 'Çok eski', published: hoursAgo(80, clock.now) }]);
  const r4 = await svc.pollOnce({ manual: true });
  assert.equal(r4.newVideos, 0);
  assert.equal(sent.length, 1);
  assert.equal(svc.state.seen[vid(4)].announced, false);

  // MAX_ANNOUNCE_PER_POLL: 5 yeni video -> 3 + 2
  ctx.feed.body = feedXml(
    [20, 21, 22, 23, 24].map((n, i) => ({ id: vid(n), title: `V${n}`, published: iso(clock.now - (10 - i) * 60_000) }))
  );
  const r5 = await svc.pollOnce({ manual: true });
  assert.equal(r5.newVideos, 3);
  assert.equal(sent.length, 4);
  const r6 = await svc.pollOnce({ manual: true });
  assert.equal(r6.newVideos, 2);
  assert.equal(sent.length, 6);
});

test('2b. BASELINE_ON_FIRST_RUN=false ise ilk yoklamada taze video duyurulur', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const { guild, sent } = createMockGuild();
  const svc = makeService({ ctx, guild, clock, cfg: { BASELINE_ON_FIRST_RUN: false } });
  ctx.feed.body = feedXml([{ id: vid(1), title: 'Taze', published: iso(T0 - 60_000) }]);
  await svc.pollOnce({ manual: true });
  assert.equal(sent.length, 1);
});

// =============================================================== 3. SHORTS
test('3. Shorts algılama (200/3xx/ağ hatası, yönlendirme izleme kapalı) ve ANNOUNCE_SHORTS=false', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const { guild, sent } = createMockGuild();
  const svc = makeService({ ctx, guild, clock });
  svc.state.initializedAt = T0 - 1;

  ctx.shorts[vid(1)] = 200;
  ctx.shorts[vid(2)] = 303;
  ctx.shorts[vid(3)] = 'throw';
  ctx.feed.body = feedXml([
    { id: vid(1), title: 'Kısa', published: iso(T0 - 3 * 60_000) },
    { id: vid(2), title: 'Normal', published: iso(T0 - 2 * 60_000) },
    { id: vid(3), title: 'Ağ hatası', published: iso(T0 - 60_000) },
  ]);
  await svc.pollOnce({ manual: true });
  assert.equal(svc.state.seen[vid(1)].kind, 'short');
  assert.equal(svc.state.seen[vid(2)].kind, 'video');
  assert.equal(svc.state.seen[vid(3)].kind, 'video'); // ağ hatasında "video" kabul edilir
  const heads = ctx.requests.filter((r) => r.url.includes('/shorts/'));
  assert.ok(heads.every((r) => r.method === 'HEAD' && r.redirect === 'manual'));
  assert.equal(sent.length, 3);
  assert.match(sent[0].embeds[0].toJSON().description, /Shorts/);

  // ANNOUNCE_SHORTS=false: Shorts atlanır
  const ctx2 = {};
  const m2 = createMockGuild();
  const svc2 = makeService({ ctx: ctx2, guild: m2.guild, clock, cfg: { ANNOUNCE_SHORTS: false } });
  svc2.state.initializedAt = T0 - 1;
  ctx2.shorts[vid(5)] = 200;
  ctx2.feed.body = feedXml([{ id: vid(5), title: 'Kısa', published: iso(T0 - 60_000) }]);
  await svc2.pollOnce({ manual: true });
  assert.equal(m2.sent.length, 0);
  assert.equal(svc2.state.seen[vid(5)].announced, false);
});

// =============================================================== 4. API ANAHTARI
test('4. YOUTUBE_API_KEY: canlı/prömiyer metni, süre; anahtar hatasında RSS\'e dönüş; anahtar sızmaz', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const { guild, sent } = createMockGuild();
  const svc = makeService({ ctx, guild, clock, env: { YOUTUBE_API_KEY: API_KEY } });
  svc.state.initializedAt = T0 - 1;

  ctx.api = { status: 200, body: JSON.stringify({ items: [{ snippet: { liveBroadcastContent: 'live' }, contentDetails: { duration: 'PT1H2M3S' } }] }) };
  ctx.feed.body = feedXml([{ id: vid(1), title: 'Canlıyız', published: iso(T0 - 60_000) }]);
  await svc.pollOnce({ manual: true });
  assert.equal(svc.state.seen[vid(1)].kind, 'live');
  const liveJson = sent[0].embeds[0].toJSON();
  assert.match(liveJson.title, /Canlı Yayındayız|Yayın Başladı/);
  assert.ok(liveJson.fields.some((f) => f.value === '1:02:03'));

  ctx.api = { status: 200, body: JSON.stringify({ items: [{ snippet: { liveBroadcastContent: 'upcoming' }, contentDetails: {} }] }) };
  ctx.feed.body = feedXml([{ id: vid(2), title: 'Prömiyer', published: iso(T0 - 30_000) }]);
  await svc.pollOnce({ manual: true });
  assert.equal(svc.state.seen[vid(2)].kind, 'premiere');
  assert.match(sent[1].embeds[0].toJSON().title, /Prömiyer/);

  // Anahtar hatalı/kotasız -> sessizce RSS'e dön (çökmez)
  ctx.api = { status: 403, body: '{"error":"quota"}' };
  ctx.feed.body = feedXml([{ id: vid(3), title: 'Normal', published: iso(T0 - 20_000) }]);
  const r = await svc.pollOnce({ manual: true });
  assert.equal(r.ok, true);
  assert.equal(svc.state.seen[vid(3)].kind, 'video');
  assert.equal(sent.length, 3);

  // Anahtar log/durum/mesajda yok
  const everything = JSON.stringify(svc.state) + svc.logs.join('\n') + JSON.stringify(sent.map((m) => m.embeds[0].toJSON()));
  assert.ok(!everything.includes(API_KEY));
});

// =============================================================== 5. KANAL KİMLİĞİ DOĞRULAMA
test('5. Kanal kimliği doğrulama: eşleşme, uyuşmazlıkta çözülen kimlik kullanılır ve uyarılır', async () => {
  const clock = { now: T0 };
  const { guild } = createMockGuild();

  const ctx = {};
  const svc = makeService({ ctx, guild, clock });
  const ok = await svc.verifyChannelId();
  assert.equal(ok.match, true);
  assert.equal(svc.channelId, CHANNEL_UC);

  const ctx2 = {};
  const svc2 = makeService({ ctx: ctx2, guild, clock, cfg: { CHANNEL_ID: 'UCyanlisyanlisyanlisyanli' } });
  const real = createMockFetch(ctx2);
  svc2.fetchImpl = real;
  const v = await svc2.verifyChannelId();
  assert.equal(v.match, false);
  assert.equal(svc2.channelId, CHANNEL_UC); // yapılandırmaya GÜVENİLMEZ
  assert.match(v.warning, /uyuşmuyor/);
  assert.ok(svc2.logs.some((l) => l.includes('uyuşmuyor')));
  // RSS artık çözülen kimlikle istenir
  ctx2.feed.body = feedXml([]);
  await svc2.pollOnce({ manual: true });
  assert.ok(ctx2.requests.some((r) => r.url.includes(`channel_id=${CHANNEL_UC}`)));

  // Sayfa okunamazsa yapılandırma kullanılır ve uyarı verilir
  const ctx3 = {};
  const svc3 = makeService({ ctx: ctx3, guild, clock });
  ctx3.page = { status: 500, body: '' };
  const v3 = await svc3.verifyChannelId();
  assert.equal(v3.resolved, null);
  assert.ok(v3.warning);
  assert.equal(svc3.channelId, CHANNEL_UC);
});

// =============================================================== 6. ŞABLONLAR
test('6. Şablon havuzu: sayılar, deterministik seçim, art arda farklı, güvenli ve 4096 sınırı içinde', async () => {
  assert.equal(TEMPLATES.video.length, 6);
  assert.equal(TEMPLATES.short.length, 3);
  assert.equal(TEMPLATES.live.length, 2);
  assert.equal(TEMPLATES.premiere.length, 2);
  const emojis = resolveEmojis(createMockGuild().guild);
  for (const [kind, list] of Object.entries(TEMPLATES)) {
    list.forEach((t, i) => {
      assert.ok(t.en.startsWith('🌍'), 'EN satırı olmalı');
      const blob = JSON.stringify(t);
      assert.ok(!/@everyone|@here|<@&/.test(blob));
      const p = buildAnnouncementPayload({
        video: { videoId: vid(1), title: 'T'.repeat(500), description: 'D '.repeat(500) },
        kind,
        templateIndex: i,
        emojis,
      });
      assert.ok(p.embeds[0].toJSON().description.length <= 4096);
    });
  }

  // Deterministik
  assert.equal(chooseTemplateIndex(vid(7), 'video'), chooseTemplateIndex(vid(7), 'video'));
  // avoid verilince farklı
  for (let n = 0; n < 30; n++) {
    const base = chooseTemplateIndex(vid(n), 'video');
    assert.notEqual(chooseTemplateIndex(vid(n), 'video', base), base);
  }

  // Art arda duyurularda aynı şablon çıkmaz
  const ctx = {};
  const clock = { now: T0 };
  const { guild } = createMockGuild();
  const svc = makeService({ ctx, guild, clock });
  svc.state.initializedAt = T0 - 1;
  const tpls = [];
  for (let n = 1; n <= 10; n++) {
    ctx.feed.body = feedXml([{ id: vid(n), title: `V${n}`, published: iso(clock.now - 30_000) }]);
    await svc.pollOnce({ manual: true });
    tpls.push(svc.state.seen[vid(n)].tpl);
    clock.now += 60_000;
  }
  for (let i = 1; i < tpls.length; i++) assert.notEqual(tpls[i], tpls[i - 1]);
});

// =============================================================== 7. METİN GÜVENLİĞİ VE EMBED
test('7. Metin güvenliği, embed yapısı, sınırlar, emoji ve düğmeler', async () => {
  const evil = 'Yeni @everyone @here <@&123456789012345678> discord.gg/abc https://evil.com **kalın** __alt__ `kod`';
  const title = cleanTitle(evil);
  assert.ok(!title.includes('@everyone') && !title.includes('@here') && !title.includes('<@&'));
  assert.ok(!title.includes('discord.gg/abc') && !title.includes('https://evil.com'));
  assert.ok(title.includes('\\*\\*kalın\\*\\*'));

  const ex = cleanExcerpt('Bak https://evil.com/x ve www.spam.org discord.gg/xyz #etiket @everyone merhaba\n\nikinci satır', 180);
  assert.ok(!/https?:|www\.|discord\.gg|#etiket|@everyone/.test(ex));
  assert.ok(!ex.includes('\n'));
  assert.ok(ex.includes('merhaba'));
  assert.ok(cleanExcerpt('x'.repeat(1000), 180).length <= 185);

  const emojis = resolveEmojis(createMockGuild().guild);
  assert.equal(emojis.yt.ok, true);
  assert.equal(emojis.yt.formatted, '<:881969youtube:1581059525023371497>');
  const p = buildAnnouncementPayload({
    video: { videoId: vid(9), title: evil, description: 'Merhaba dünya', publishedAt: T0 },
    kind: 'video',
    templateIndex: 0,
    emojis,
    channelName: 'Piyade World',
    thumbnailUrl: `https://i.ytimg.com/vi/${vid(9)}/maxresdefault.jpg`,
  });
  const j = p.embeds[0].toJSON();
  assert.equal(j.color, 0xFF6B6B);
  assert.equal(j.url, `https://www.youtube.com/watch?v=${vid(9)}`);
  assert.ok(j.title.startsWith('<:881969youtube:1581059525023371497> '));
  assert.ok(j.description.includes('<:Gemini_Generated_Image_aa1vj7aa1:1581062566426181814>'));
  assert.ok(j.description.includes('> 💬 Merhaba dünya'));
  assert.equal(j.image.url, `https://i.ytimg.com/vi/${vid(9)}/maxresdefault.jpg`);
  assert.equal(j.author.url, 'https://www.youtube.com/@Piyade_world');
  assert.equal(j.footer.text, 'Piyade World • YouTube');
  assert.equal(j.timestamp, new Date(T0).toISOString());
  // Özel emoji yazar adı ve alt bilgide ASLA yok
  assert.ok(!/<a?:\w+:\d+>/.test(j.footer.text) && !/<a?:\w+:\d+>/.test(j.author.name));
  assert.ok(j.title.length <= 256 && j.description.length <= 4096);

  // Düğmeler: bağlantı düğmeleri + emoji nesnesi
  const btns = p.components[0].components.map((b) => b.toJSON());
  assert.equal(btns.length, 3);
  assert.ok(btns.every((b) => b.style === 5));
  assert.equal(btns[0].url, `https://www.youtube.com/watch?v=${vid(9)}`);
  assert.equal(btns[0].emoji.id, '1581059525023371497');
  assert.equal(btns[1].url, 'https://www.youtube.com/@Piyade_world?sub_confirmation=1');
  assert.equal(btns[1].emoji.name, '🔔');
  assert.equal(btns[2].url, 'https://www.youtube.com/@Piyade_world');
  assert.equal(btns[2].emoji.id, '1581062566426181814');

  // Emoji sunucuda yoksa / ad uyuşmuyorsa yedek emoji
  const none = resolveEmojis(createMockGuild({ emojis: [] }).guild);
  assert.equal(none.yt.ok, false);
  assert.equal(none.yt.formatted, '📺');
  assert.equal(none.piyade.formatted, '👑');
  const mism = resolveEmojis(createMockGuild({ emojis: [{ id: '1581059525023371497', name: 'baska_ad' }] }).guild);
  assert.equal(mism.yt.reason, 'NAME_MISMATCH');
  const pf = buildAnnouncementPayload({ video: { videoId: vid(9), title: 'x' }, emojis: none });
  assert.equal(pf.components[0].components[0].toJSON().emoji.name, '📺');
  assert.equal(pf.components[0].components[0].toJSON().emoji.id, undefined);
});

// =============================================================== 8. PING DAVRANIŞI
test('8. Ping: varsayılan hiç yok; PING_ROLE_ID doluysa yalnızca o rol; testte ASLA ping yok', async () => {
  const emojis = resolveEmojis(createMockGuild().guild);
  const v = { videoId: vid(1), title: 'x' };
  const def = buildAnnouncementPayload({ video: v, emojis });
  assert.equal(def.content, '');
  assert.deepEqual(def.allowedMentions, { roles: [], users: [], parse: [] });

  const withRole = buildAnnouncementPayload({ video: v, emojis, config: { ...YOUTUBE, PING_ROLE_ID: '111222333444555666' } });
  assert.equal(withRole.content, '<@&111222333444555666>');
  assert.deepEqual(withRole.allowedMentions, { roles: ['111222333444555666'], users: [], parse: [] });

  const asTest = buildAnnouncementPayload({ video: v, emojis, isTest: true, config: { ...YOUTUBE, PING_ROLE_ID: '111222333444555666' } });
  assert.ok(asTest.content.includes('TEST'));
  assert.ok(!asTest.content.includes('<@&'));
  assert.deepEqual(asTest.allowedMentions.roles, []);
});

// =============================================================== 9. KUYRUK, YENİDEN DENEME, YENİDEN BAŞLATMA
test('9. Gönderim kuyruğu: yeniden deneme, 5 deneme sonrası uyarı, yeniden başlatma ve kaçan video', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const errs = [{ status: 500 }, { status: 500 }];
  const m = createMockGuild({ sendErrors: errs });
  const db = createMemDb();
  const svc = makeService({ ctx, guild: m.guild, clock, db });
  svc.state.initializedAt = T0 - 1;
  ctx.feed.body = feedXml([{ id: vid(1), title: 'Kuyruk', published: iso(T0 - 60_000) }]);

  await svc.pollOnce({ manual: true });
  assert.equal(m.sent.length, 0);
  assert.equal(svc.state.queue.length, 1);
  assert.equal(svc.state.queue[0].attempts, 1);
  assert.equal(svc.state.seen[vid(1)].announced, false);

  // Bot yeniden başlar: kuyruk kalıcıdır
  const db2 = db.restart();
  const svc2 = makeService({ ctx, guild: m.guild, clock, db: db2 });
  assert.equal(svc2.state.queue.length, 1);
  clock.now += 2500;
  await svc2.processQueue(); // 2. hata
  assert.equal(svc2.state.queue[0].attempts, 2);
  clock.now += 6000;
  await svc2.processQueue(); // başarı
  assert.equal(m.sent.length, 1);
  assert.equal(svc2.state.queue.length, 0);
  assert.equal(svc2.state.seen[vid(1)].announced, true);

  // 5 deneme sonunda vazgeç + kimliksiz uyarı
  const m2 = createMockGuild({ sendErrors: Array.from({ length: 10 }, () => ({ code: 50013 })) });
  const ctxB = {};
  const svc3 = makeService({ ctx: ctxB, guild: m2.guild, clock });
  svc3.state.initializedAt = clock.now - 1;
  ctxB.feed.body = feedXml([{ id: vid(2), title: 'Hatalı', published: iso(clock.now - 60_000) }]);
  await svc3.pollOnce({ manual: true });
  for (let i = 0; i < 6; i++) {
    clock.now += 4 * 60 * 1000;
    await svc3.processQueue();
  }
  assert.equal(svc3.state.queue.length, 0);
  assert.equal(m2.sent.length, 0);
  assert.equal(m2.alerts.length, 1);
  assert.ok(m2.alerts[0].content.includes(vid(2)));

  // Duyuru kanalı hiç yoksa çökme yok
  const m3 = createMockGuild({ withChannel: false });
  const ctxC = {};
  const svc4 = makeService({ ctx: ctxC, guild: m3.guild, clock });
  svc4.state.initializedAt = clock.now - 1;
  ctxC.feed.body = feedXml([{ id: vid(3), title: 'Kanalsız', published: iso(clock.now - 60_000) }]);
  const r = await svc4.pollOnce({ manual: true });
  assert.equal(r.ok, true);
  assert.equal(svc4.state.queue.length, 1);

  // Bot kapalıyken yayınlanan video: yeniden başlayınca MAX_AGE içinde yakalanır
  const m4 = createMockGuild();
  const ctxD = {};
  const svc5 = makeService({ ctx: ctxD, guild: m4.guild, clock });
  svc5.state.initializedAt = clock.now - 10 * 3600 * 1000;
  ctxD.feed.body = feedXml([{ id: vid(4), title: 'Kaçan', published: iso(clock.now - 5 * 3600 * 1000) }]);
  await svc5.pollOnce({ manual: true });
  assert.equal(m4.sent.length, 1);
});

// =============================================================== 10. RSS / KAYNAK HATASI
test('10. Kaynak hatası: üstel geri çekilme, 3 saat (180 dk) sonra tek uyarı, cooldown 12 saat, düzelince bilgi yok', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const m = createMockGuild();
  const svc = makeService({ ctx, guild: m.guild, clock });
  svc.state.initializedAt = T0 - 1;
  ctx.feed = { status: 503, body: '' };

  const r1 = await svc.pollOnce({ manual: true });
  assert.equal(r1.ok, false);
  assert.equal(r1.errorCode, 'channel-rss=HTTP_503,playlist-rss=HTTP_503');
  assert.equal(svc.state.lastPollOk, false);
  const skipped = await svc.pollOnce({ manual: false });
  assert.equal(skipped.reason, 'BACKOFF');
  assert.equal(m.alerts.length, 0);

  // 30 dk sonra henüz uyarı gitmez (yeni eşik 3 saat = 180 dk)
  clock.now += 31 * 60 * 1000;
  await svc.pollOnce({ manual: true });
  assert.equal(m.alerts.length, 0);

  // 181 dk sonra uyarı gider
  clock.now += 151 * 60 * 1000;
  await svc.pollOnce({ manual: true });
  assert.equal(m.alerts.length, 1);
  assert.match(m.alerts[0].content, /YouTube kaynakları ulaşılamıyor \(detay: `channel-rss=HTTP_503,playlist-rss=HTTP_503`\)/);

  // 1 saat sonra (12 saat cooldown içinde) tekrar gitmez
  clock.now += 60 * 60 * 1000;
  await svc.pollOnce({ manual: true });
  assert.equal(m.alerts.length, 1);

  // 12 saat geçince tekrar uyarı gider
  clock.now += 721 * 60 * 1000;
  await svc.pollOnce({ manual: true });
  assert.equal(m.alerts.length, 2);

  // Düzelince normale döner ve düzelme bilgi mesajı ATMAZ
  ctx.feed = { status: 200, body: feedXml([]) };
  const good = await svc.pollOnce({ manual: true });
  assert.equal(good.ok, true);
  assert.equal(m.alerts.length, 2);
});

// =============================================================== 11. /entegrasyon youtube
test('11. /entegrasyon youtube: yetki, durum, önizleme kanala göndermez, test etiketli ve pingsiz, yoklama', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const m = createMockGuild({ emojis: [{ id: '1581062566426181814', name: 'Gemini_Generated_Image_aa1vj7aa1' }] });
  const svc = makeService({ ctx, guild: m.guild, clock });
  ctx.feed.body = feedXml([{ id: vid(1), title: 'Son Video', published: iso(T0 - 3600_000), desc: 'özet' }]);

  const json = entegrasyonCmd.data.toJSON();
  const yt = json.options.find((o) => o.name === 'youtube');
  assert.ok(yt);
  assert.deepEqual(yt.options.map((o) => o.name).sort(), ['durum', 'onizleme', 'test', 'yoklama']);
  assert.ok(json.options.find((o) => o.name === 'shopier')); // Shopier bozulmadı

  const mkInt = ({ sub, roleIds, template = null }) => {
    const out = { replied: null, edited: null };
    return {
      guild: m.guild,
      member: { id: 'u1', roles: { cache: new Collection(roleIds.map((r) => [r, { id: r }])) } },
      options: { getSubcommandGroup: () => 'youtube', getSubcommand: () => sub, getInteger: () => template },
      deferReply: async () => {},
      reply: async (p) => {
        out.replied = p;
      },
      editReply: async (p) => {
        out.edited = p;
      },
      out,
    };
  };

  const nonDev = mkInt({ sub: 'durum', roleIds: ['1'] });
  await entegrasyonCmd.execute(nonDev, { youtubeService: svc });
  assert.ok(nonDev.out.replied.content.includes('❌'));

  const dev = [rootConfig.ROLES.DEVELOPER];
  const durum = mkInt({ sub: 'durum', roleIds: dev });
  await entegrasyonCmd.execute(durum, { youtubeService: svc });
  const durumStr = JSON.stringify(durum.out.edited);
  assert.ok(durumStr.includes('YouTube Duyuru Durumu'));
  assert.ok(durumStr.includes('yedek')); // YouTube emojisi eksik -> uyarı
  assert.ok(!durumStr.includes(API_KEY));

  const prev = mkInt({ sub: 'onizleme', roleIds: dev, template: 3 });
  await entegrasyonCmd.execute(prev, { youtubeService: svc });
  assert.ok(prev.out.edited.content.includes('Önizleme'));
  assert.ok(prev.out.edited.content.includes('şablon 3/6'));
  assert.equal(prev.out.edited.embeds.length, 1);
  assert.equal(m.sent.length, 0); // kanala ATMAZ

  const tst = mkInt({ sub: 'test', roleIds: dev });
  await entegrasyonCmd.execute(tst, { youtubeService: svc });
  assert.equal(m.sent.length, 1);
  assert.ok(m.sent[0].content.includes('TEST'));
  assert.deepEqual(m.sent[0].allowedMentions.roles, []);
  assert.ok(m.sent[0].embeds[0].toJSON().title.includes('🧪 TEST'));
  assert.deepEqual(svc.state.seen, {}); // gerçek duyuru kaydı yok
  assert.equal(svc.state.lastAnnounced, null);

  const poll = mkInt({ sub: 'yoklama', roleIds: dev });
  await entegrasyonCmd.execute(poll, { youtubeService: svc });
  assert.match(poll.out.edited.content, /Yoklama tamamlandı/);
  assert.equal(m.sent.length, 1); // ilk kurulum: sessiz taban
});

// =============================================================== 12. KALICILIK
test('12. database.js youtubeState init/save kalıcılığı ve temizlik', () => {
  database.init();
  database.setYoutubeState({
    initializedAt: 1730000000000,
    lastPollOk: true,
    channelId: CHANNEL_UC,
    seen: { [vid(1)]: { at: 1730000000000, announced: true, messageId: '123', kind: 'short', title: 'Merhaba', tpl: 2 }, 'bozuk anahtar!': { at: 1 } },
    queue: [{ videoId: vid(2), title: 'Bekleyen', description: 'd', publishedAt: 1730000000000, kind: 'live', attempts: 2, nextAt: 5, durationSec: 90 }],
    lastTpl: { video: 3, short: 99 },
    lastAnnounced: { videoId: vid(1), title: 'Merhaba', at: 1730000000000 },
  });
  database.init(); // diskten yeniden yükle
  const st = database.getYoutubeState();
  assert.equal(st.initializedAt, 1730000000000);
  assert.equal(st.channelId, CHANNEL_UC);
  assert.equal(st.seen[vid(1)].announced, true);
  assert.equal(st.seen[vid(1)].kind, 'short');
  assert.equal(st.seen[vid(1)].tpl, 2);
  assert.equal(st.seen['bozuk anahtar!'], undefined);
  assert.equal(st.queue.length, 1);
  assert.equal(st.queue[0].durationSec, 90);
  assert.equal(st.lastTpl.video, 3);
  assert.equal(st.lastTpl.short, undefined);
  assert.equal(st.lastAnnounced.videoId, vid(1));
});

// =============================================================== 13. 180 GÜN TEMİZLİK
test('13. 180 günden eski görülmüş kayıtlar silinir', async () => {
  const ctx = {};
  const clock = { now: T0 };
  const m = createMockGuild();
  const svc = makeService({ ctx, guild: m.guild, clock });
  svc.state.initializedAt = T0 - 1;
  svc.state.seen[vid(50)] = { at: T0 - 200 * 86400000, announced: true, messageId: null, kind: 'video', title: null, tpl: null };
  svc.state.seen[vid(51)] = { at: T0 - 10 * 86400000, announced: true, messageId: null, kind: 'video', title: null, tpl: null };
  ctx.feed.body = feedXml([]);
  await svc.pollOnce({ manual: true });
  assert.equal(svc.state.seen[vid(50)], undefined);
  assert.ok(svc.state.seen[vid(51)]);
});
