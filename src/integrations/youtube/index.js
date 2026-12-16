/**
 * YouTube Video Duyurusu Servisi (src/integrations/youtube/index.js)
 *
 * - RSS'i her POLL_SEC (180 sn) yoklar; yeni videoyu açık kırmızı embed ile Discord'a duyurur.
 * - İlk kurulumda mevcut tüm videolar sessizce "görüldü" yapılır (BASELINE_ON_FIRST_RUN).
 * - MAX_AGE_HOURS'tan eski video ASLA duyurulmaz; aynı video videoId ile kalıcı olarak yalnızca bir kez duyurulur.
 * - Gönderim kalıcı kuyruktan yapılır (geri çekilmeyle 5 deneme); bot yeniden başlarsa kaçanlar bir sonraki yoklamada yakalanır.
 * - YOUTUBE_API_KEY isteğe bağlıdır ve ASLA loglanmaz; hata/kotada sessizce RSS'e dönülür.
 */

const { PermissionFlagsBits } = require('discord.js');
const rootConfig = require('../../../config');
const defaultDb = require('../../utils/database');
const { YOUTUBE: defaultConfig } = require('../../../config/integrations.config');
const { getStaffChannel } = require('../../utils/staffChannels');
const { classifyDiscordError } = require('../shopier/notifier');
const rss = require('./rss');
const { fetchLatestVideos } = require('../youtubeSource');
const { chooseTemplateIndex, templateCount, normalizeKind } = require('./templates');
const { resolveEmojis, buildAnnouncementPayload } = require('./format');

const DAY_MS = 24 * 60 * 60 * 1000;

class YoutubeIntegrationService {
  constructor({
    config = defaultConfig,
    envObj = process.env,
    db = defaultDb,
    fetchImpl = null,
    nowFn = () => Date.now(),
    logger = console,
  } = {}) {
    this.config = { ...defaultConfig, ...config };
    this.db = db;
    this.fetchImpl = fetchImpl;
    this.now = nowFn;
    this.logger = logger;
    this.apiKey = String(envObj?.YOUTUBE_API_KEY || '').trim().replace(/^['"]+|['"]+$/g, '') || null;

    this._guild = null;
    this._running = false;
    this._sending = false;
    this._nextPollAllowedAt = 0;
    this._consecutiveErrors = 0;
    this._firstFailAt = null;
    this._timers = { poll: null, queue: null };
    this._active = false;

    this._emojis = null;
    this._verification = { checked: false, configured: this.config.CHANNEL_ID, resolved: null, match: null, source: 'config', warning: null, checkedAt: null };
    this._channelCheck = { found: false, ok: false, missingPermissions: [] };
    this._stats = { polls: 0, pollErrors: 0, announced: 0, sendErrors: 0 };
  }

  // ---- Durum yardımcıları ----
  get state() {
    return this.db.getYoutubeState();
  }

  /**
   * Kalıcı kaydet. Nesne kimliğini bozmamak için db.save() kullanılır (eşzamanlı yoklama ve gönderim
   * aynı durum nesnesi üzerinde çalışır); normalizasyon açılışta yüklenirken yapılır.
   */
  save() {
    if (typeof this.db.save === 'function') this.db.save();
    else this.db.setYoutubeState(this.state, { immediate: true });
  }

  /** Doğrulanmış (veya yapılandırılmış) kanal kimliği */
  get channelId() {
    return this.state.channelId || this.config.CHANNEL_ID;
  }

  // ---- Başlatma ----
  async initForGuild(guild) {
    this._guild = guild || null;
    if (!this.config.ENABLED) {
      this.logger.info?.('[YOUTUBE] Duyuru sistemi kapalı (YOUTUBE_ENABLED=false).');
      return { ok: true, enabled: false };
    }

    this._emojis = resolveEmojis(this._guild, this.config);
    await this.verifyChannelId();
    await this.inspectDiscordChannel();

    for (const [name, e] of Object.entries(this._emojis)) {
      if (!e.ok) this.logger.warn?.(`[YOUTUBE UYARI] ${name} emojisi sunucuda doğrulanamadı (${e.reason}); yedek emoji kullanılacak.`);
    }
    if (!this._channelCheck.ok) {
      this.logger.warn?.(`[YOUTUBE UYARI] Duyuru kanalı erişim/izin sorunu: ${this._channelCheck.found ? this._channelCheck.missingPermissions.join(', ') : 'kanal bulunamadı'}.`);
    }

    await this.pollOnce({ manual: false }).catch(() => {});
    this._startTimers();
    return { ok: true, enabled: true };
  }

  _startTimers() {
    this._stopTimers();
    this._active = true;
    this._scheduleNextPoll();
    this._timers.queue = setInterval(() => {
      if (this.state.queue.length > 0) this.processQueue().catch(() => {});
    }, 10_000);
    if (this._timers.queue?.unref) this._timers.queue.unref();
  }

  /**
   * Bir sonraki yoklamayı ±%20 rastgele sapma (jitter) ile planlar (istek yığılmasını önler).
   */
  _scheduleNextPoll() {
    if (!this._active) return;
    const baseMs = Math.max(30, Number(this.config.POLL_SEC) || 180) * 1000;
    const jitterMs = Math.round(baseMs * (0.8 + Math.random() * 0.4));
    this._timers.poll = setTimeout(() => {
      this.pollOnce({ manual: false })
        .catch(() => {})
        .finally(() => {
          this._scheduleNextPoll();
        });
    }, jitterMs);
    if (this._timers.poll?.unref) this._timers.poll.unref();
  }

  _stopTimers() {
    this._active = false;
    if (this._timers.poll) clearTimeout(this._timers.poll);
    if (this._timers.queue) clearInterval(this._timers.queue);
    this._timers.poll = null;
    this._timers.queue = null;
  }

  shutdown() {
    this._stopTimers();
  }

  // ---- Kanal kimliği doğrulama ----
  /**
   * @handle sayfasından canonical kimliği okur ve CHANNEL_ID ile karşılaştırır.
   * UYUŞMAZLIKTA yapılandırmaya GÜVENİLMEZ: çözülen kimlik kullanılır ve net uyarı verilir.
   */
  async verifyChannelId() {
    const configured = this.config.CHANNEL_ID;
    const v = { checked: true, configured, resolved: null, match: null, source: 'config', warning: null, checkedAt: this.now() };
    try {
      const resolved = await rss.fetchChannelIdFromHandle(this.config.CHANNEL_URL, {
        timeoutMs: this.config.HTTP_TIMEOUT_MS,
        fetchImpl: this.fetchImpl,
      });
      if (resolved) {
        v.resolved = resolved;
        v.match = resolved === configured;
        v.source = 'page';
        if (!v.match) {
          v.warning = `Yapılandırılan kanal kimliği (${configured}) ${this.config.HANDLE} sayfasındaki kimlikle (${resolved}) uyuşmuyor; sayfadaki kimlik kullanılıyor.`;
          this.logger.warn?.(`[YOUTUBE UYARI] ${v.warning}`);
        }
        this.state.channelId = resolved;
      } else {
        v.warning = 'Kanal sayfasından kimlik okunamadı; yapılandırılmış kimlik kullanılıyor.';
        if (!this.state.channelId) this.state.channelId = configured;
      }
    } catch (err) {
      v.warning = `Kanal kimliği doğrulanamadı (${err?.code || 'HATA'}); yapılandırılmış kimlik kullanılıyor.`;
      if (!this.state.channelId) this.state.channelId = configured;
    }
    this._verification = v;
    this.save();
    return v;
  }

  async _resolveChannel(guild, channelId) {
    if (!channelId) return null;
    const id = String(channelId);
    const clientObj = guild?.client || this._guild?.client || null;
    if (clientObj?.channels) {
      let ch = clientObj.channels.cache?.get?.(id) || null;
      if (!ch && typeof clientObj.channels.fetch === 'function') {
        ch = await clientObj.channels.fetch(id).catch(() => null);
      }
      if (ch && typeof ch.send === 'function') return ch;
    }
    if (!guild) return null;
    let ch = guild.channels?.cache?.get?.(id) || null;
    if (!ch && typeof guild.channels?.fetch === 'function') ch = await guild.channels.fetch(id).catch(() => null);
    return ch && typeof ch.send === 'function' ? ch : null;
  }

  async inspectDiscordChannel(guild = this._guild) {
    const ch = await this._resolveChannel(guild, this.config.DISCORD_CHANNEL_ID);
    if (!ch) {
      this._channelCheck = { found: false, ok: false, missingPermissions: [] };
      return this._channelCheck;
    }
    const me = guild.members?.me || null;
    const required = [
      [PermissionFlagsBits.ViewChannel, 'Kanalı Görüntüle'],
      [PermissionFlagsBits.SendMessages, 'Mesaj Gönder'],
      [PermissionFlagsBits.EmbedLinks, 'Bağlantı Yerleştir'],
      [PermissionFlagsBits.UseExternalEmojis, 'Harici Emoji Kullan'],
    ];
    const missing = [];
    if (me && typeof ch.permissionsFor === 'function') {
      const perms = ch.permissionsFor(me);
      for (const [flag, label] of required) if (!perms?.has?.(flag)) missing.push(label);
    }
    this._channelCheck = { found: true, ok: missing.length === 0, missingPermissions: missing };
    return this._channelCheck;
  }

  // ---- Video sınıflandırma ----
  /**
   * Video türünü belirler: API anahtarı varsa canlı/prömiyer, yoksa/hatada Shorts HEAD denetimi.
   */
  async classify(entry) {
    const opts = { timeoutMs: this.config.HTTP_TIMEOUT_MS, fetchImpl: this.fetchImpl };
    let details = null;
    if (this.apiKey) details = await rss.fetchVideoDetails(entry.videoId, this.apiKey, opts);
    if (details?.live === 'live') return { kind: 'live', durationSec: details.durationSec };
    if (details?.live === 'upcoming') return { kind: 'premiere', durationSec: details.durationSec };
    const isShort = await rss.detectShort(entry.videoId, opts);
    return { kind: isShort ? 'short' : 'video', durationSec: details?.durationSec || null };
  }

  _pickTemplate(videoId, kind, forced = null) {
    if (Number.isInteger(forced)) return ((forced % templateCount(kind)) + templateCount(kind)) % templateCount(kind);
    return chooseTemplateIndex(videoId, kind, this.state.lastTpl?.[normalizeKind(kind)] ?? null);
  }

  // ---- Yoklama ----
  /**
   * Çoklu kaynak (API -> kanal RSS -> yükleme listesi RSS) ile son videoları getirir.
   * Test ortamında fetchImpl verilmişse globalThis.fetch geçici olarak ona bağlanır.
   */
  async _fetchEntriesFromSources() {
    const apiKey = this.apiKey !== undefined ? this.apiKey : (process.env.YOUTUBE_API_KEY || null);
    let res;
    if (this.fetchImpl && this.fetchImpl !== globalThis.fetch) {
      const prevFetch = globalThis.fetch;
      globalThis.fetch = this.fetchImpl;
      try {
        res = await fetchLatestVideos(this.channelId, { apiKey });
      } finally {
        globalThis.fetch = prevFetch;
      }
    } else {
      res = await fetchLatestVideos(this.channelId, { apiKey });
    }

    const entries = (res.items || []).map((item) => {
      const ms = typeof item.publishedAt === 'number' ? item.publishedAt : Date.parse(item.publishedAt || '');
      return {
        videoId: item.videoId,
        title: item.title || '',
        description: item.description || '',
        publishedAt: Number.isFinite(ms) ? ms : null,
        url: `https://www.youtube.com/watch?v=${item.videoId}`,
      };
    });
    entries.sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0));
    return { source: res.source || null, entries };
  }

  /**
   * Tek yoklama turu. manual=true iken geri çekilme beklemesi atlanır.
   * Dönüş: { ok, source, newVideos, baselined, ... }
   */
  async pollOnce({ manual = false } = {}) {
    if (!this.config.ENABLED) return { ok: false, errorCode: 'DISABLED', newVideos: 0 };
    if (this._running) return { ok: true, skipped: true, reason: 'IN_PROGRESS', newVideos: 0 };
    const now = this.now();
    if (!manual && now < this._nextPollAllowedAt) return { ok: true, skipped: true, reason: 'BACKOFF', newVideos: 0 };

    this._running = true;
    try {
      this._stats.polls += 1;
      const feed = await this._fetchEntriesFromSources();

      const st = this.state;
      st.lastSource = feed.source;
      const isFirstRun = !st.initializedAt;
      let newVideos = 0;
      let baselined = 0;
      const maxAgeMs = Math.max(1, Number(this.config.MAX_AGE_HOURS) || 72) * 60 * 60 * 1000;

      if (isFirstRun && this.config.BASELINE_ON_FIRST_RUN) {
        for (const e of feed.entries) {
          if (!st.seen[e.videoId]) {
            st.seen[e.videoId] = { at: now, announced: false, messageId: null, kind: 'video', title: null, tpl: null };
            baselined += 1;
          }
        }
        st.initializedAt = now;
      } else {
        // En eskiden yeniye işle; poll başına en çok MAX_ANNOUNCE_PER_POLL duyuru, kalanı sonraki yoklamaya
        const fresh = feed.entries.filter((e) => !st.seen[e.videoId]).reverse();
        let budget = Math.max(1, Number(this.config.MAX_ANNOUNCE_PER_POLL) || 3);
        for (const e of fresh) {
          const tooOld = !e.publishedAt || now - e.publishedAt > maxAgeMs;
          if (tooOld) {
            // Eski (veya zamanı bilinmeyen) video asla duyurulmaz
            st.seen[e.videoId] = { at: now, announced: false, messageId: null, kind: 'video', title: null, tpl: null };
            continue;
          }
          if (budget <= 0) break; // Kalanlar sonraki yoklamada (görülmüş işaretlenmez)
          const cls = await this.classify(e);
          if (cls.kind === 'short' && !this.config.ANNOUNCE_SHORTS) {
            st.seen[e.videoId] = { at: now, announced: false, messageId: null, kind: 'short', title: null, tpl: null };
            continue;
          }
          const tpl = this._pickTemplate(e.videoId, cls.kind);
          st.lastTpl[normalizeKind(cls.kind)] = tpl;
          st.seen[e.videoId] = { at: now, announced: false, messageId: null, kind: cls.kind, title: e.title.slice(0, 150), tpl };
          st.queue.push({
            videoId: e.videoId,
            title: e.title.slice(0, 300),
            description: e.description.slice(0, 600),
            publishedAt: e.publishedAt,
            kind: cls.kind,
            attempts: 0,
            nextAt: now,
            firstEnqueuedAt: now,
            durationSec: cls.durationSec || null,
          });
          newVideos += 1;
          budget -= 1;
        }
        if (isFirstRun) st.initializedAt = now;
      }

      // 180 günden eski görülmüş kayıtları temizle
      const retentionMs = (Number(this.config.STATE_RETENTION_DAYS) || 180) * DAY_MS;
      const queued = new Set(st.queue.map((q) => q.videoId));
      for (const [vid, rec] of Object.entries(st.seen)) {
        if (!queued.has(vid) && now - (rec.at || 0) > retentionMs) delete st.seen[vid];
      }

      st.lastPollAt = now;
      st.lastPollOk = true;
      st.lastError = null;
      this.save();
      this._consecutiveErrors = 0;
      this._firstFailAt = null;
      this._nextPollAllowedAt = 0;

      await this.processQueue();
      return { ok: true, skipped: false, firstRun: isFirstRun, source: feed.source, newVideos, baselined, fetched: feed.entries.length };
    } catch (err) {
      this._stats.pollErrors += 1;
      this._consecutiveErrors += 1;
      if (!this._firstFailAt) this._firstFailAt = now;
      const code = Array.isArray(err?.sources) ? err.message : (err?.code || err?.message || 'POLL_ERROR');
      const base = (Number(this.config.POLL_SEC) || 180) * 1000;
      const backoff = err?.retryAfterMs || Math.min(15 * 60 * 1000, base * 2 ** Math.min(this._consecutiveErrors - 1, 3));
      this._nextPollAllowedAt = now + backoff;

      const st = this.state;
      st.lastPollAt = now;
      st.lastPollOk = false;
      st.lastError = String(code).slice(0, 240);
      this.save();
      await this._maybeAlertFailure(now).catch(() => {});
      return { ok: false, skipped: false, errorCode: code, backoffMs: backoff, newVideos: 0 };
    } finally {
      this._running = false;
    }
  }

  /**
   * Tüm YouTube kaynakları 3 saat (180 dk) üst üste başarısızsa 12 saatte bir tek uyarı gönderir (düzelince mesaj yok).
   */
  async _maybeAlertFailure(now) {
    const failMs = (Number(this.config.FAIL_ALERT_AFTER_MIN) || 180) * 60 * 1000;
    const coolMs = (Number(this.config.FAIL_ALERT_COOLDOWN_MIN) || 720) * 60 * 1000;
    if (!this._firstFailAt || now - this._firstFailAt < failMs) return;
    const st = this.state;
    if (st.lastFailAlertAt && now - st.lastFailAlertAt < coolMs) return;
    st.lastFailAlertAt = now;
    this.save();
    await this._alert(`⚠️ YouTube kaynakları ulaşılamıyor (detay: \`${st.lastError || 'HATA'}\`). Yeni video duyuruları gecikebilir.`);
  }

  async _alert(text) {
    this.logger.warn?.(`[YOUTUBE UYARI] ${text.replace(/[`*]/g, '')}`);
    const alertId = this.config.ALERT_CHANNEL_ID;
    const clientObj = this._guild?.client || null;
    let ch = null;
    if (clientObj && alertId && String(alertId) === String(rootConfig.STAFF_CHANNELS?.AUDIT_LOG || '')) {
      ch = await getStaffChannel(clientObj, rootConfig, 'AUDIT_LOG');
    }
    if (!ch) {
      ch = await this._resolveChannel(this._guild, alertId);
    }
    if (!ch) return;

    const pingRoles = Array.isArray(this.config.ALERT_PING_ROLE_IDS)
      ? this.config.ALERT_PING_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
      : Array.isArray(rootConfig.MANAGEMENT_PING?.ALERT_ROLE_IDS)
        ? rootConfig.MANAGEMENT_PING.ALERT_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
        : [];
    const pingPrefix = pingRoles.length > 0 ? `${pingRoles.map((r) => `<@&${r}>`).join(' ')} ` : '';
    const content = `${pingPrefix}${text}`.slice(0, 1900);
    await ch.send({ content, allowedMentions: { parse: [], roles: pingRoles } }).catch(() => {});
  }

  // ---- Gönderim kuyruğu ----
  _buildPayloadFor(item, { templateIndex, thumbnailUrl, isTest = false }) {
    if (!this._emojis) this._emojis = resolveEmojis(this._guild, this.config);
    return buildAnnouncementPayload({
      video: { videoId: item.videoId, title: item.title, description: item.description, publishedAt: item.publishedAt },
      kind: item.kind,
      templateIndex,
      emojis: this._emojis,
      config: this.config,
      channelName: this.state.channelName || 'Piyade World',
      thumbnailUrl,
      durationText: item.durationSec ? rss.formatDuration(item.durationSec) : null,
      isTest,
    });
  }

  async processQueue() {
    if (this._sending || !this._guild) return { processed: 0 };
    this._sending = true;
    let processed = 0;
    try {
      const now0 = this.now();
      const due = this.state.queue.filter((q) => (q.nextAt || 0) <= now0);
      for (const item of due) {
        await this._sendOne(item);
        processed += 1;
      }
    } finally {
      this._sending = false;
    }
    return { processed };
  }

  async _sendOne(item) {
    const st = this.state;
    const now = this.now();
    const remove = () => {
      st.queue = st.queue.filter((q) => q.videoId !== item.videoId);
    };
    const seenRec = st.seen[item.videoId];

    // Zaten duyurulmuşsa (örn. çift kayıt) sessizce kuyruktan çıkar
    if (seenRec?.announced) {
      remove();
      this.save();
      return;
    }
    // Beklerken MAX_AGE_HOURS'u aştıysa duyurma
    const maxAgeMs = (Number(this.config.MAX_AGE_HOURS) || 72) * 60 * 60 * 1000;
    if (!item.publishedAt || now - item.publishedAt > maxAgeMs) {
      remove();
      this.save();
      return;
    }

    try {
      const channel = await this._resolveChannel(this._guild, this.config.DISCORD_CHANNEL_ID);
      if (!channel) {
        const e = new Error('Duyuru kanalı bulunamadı.');
        e.code = 'CHANNEL_NOT_FOUND';
        throw e;
      }
      const thumb = await rss.pickThumbnail(item.videoId, { timeoutMs: this.config.HTTP_TIMEOUT_MS, fetchImpl: this.fetchImpl });
      const tplIdx = Number.isInteger(seenRec?.tpl) ? seenRec.tpl : this._pickTemplate(item.videoId, item.kind);
      const sent = await channel.send(this._buildPayloadFor(item, { templateIndex: tplIdx, thumbnailUrl: thumb }));

      st.seen[item.videoId] = {
        ...(seenRec || { at: now, kind: item.kind, title: item.title.slice(0, 150) }),
        announced: true,
        messageId: sent?.id ? String(sent.id) : null,
        tpl: tplIdx,
      };
      st.lastAnnounced = { videoId: item.videoId, title: item.title.slice(0, 150), at: now };
      remove();
      this.save();
      this._stats.announced += 1;
    } catch (err) {
      this._stats.sendErrors += 1;
      const cls = classifyDiscordError(err);
      const attempts = (item.attempts || 0) + 1;
      const maxAttempts = Number(this.config.SEND_MAX_ATTEMPTS) || 5;

      if (attempts >= maxAttempts) {
        // Vazgeç: kimliksiz uyarı (video kimliği ve hata kodu)
        remove();
        this.save();
        await this._alert(`⚠️ YouTube duyurusu ${maxAttempts} denemede gönderilemedi (\`${cls.code}\`, video: \`${item.videoId}\`). Kanal izinlerini kontrol edin.`);
        return;
      }
      const backoffs = this.config.SEND_BACKOFF_MS || [2000, 5000, 15000, 60000, 180000];
      const delay = cls.retryAfterMs || backoffs[Math.min(attempts - 1, backoffs.length - 1)];
      item.attempts = attempts;
      item.nextAt = now + delay;
      item.lastErrorCode = cls.code;
      this.save();
    }
  }

  // ---- /entegrasyon youtube yardımcıları ----
  async _latestEntry() {
    const feed = await this._fetchEntriesFromSources();
    return { feed, entry: feed.entries[0] || null };
  }

  /**
   * En son videoyu (seçilebilir şablonla) hazırlar; kanala GÖNDERMEZ.
   */
  async buildPreview({ templateNumber = null, guild = this._guild, isTest = false } = {}) {
    if (guild && guild !== this._guild) this._emojis = resolveEmojis(guild, this.config);
    else if (!this._emojis) this._emojis = resolveEmojis(guild, this.config);
    const { feed, entry } = await this._latestEntry();
    if (!entry) return { ok: false, code: 'NO_VIDEO' };
    const cls = await this.classify(entry);
    const forced = Number.isInteger(templateNumber) ? templateNumber - 1 : null;
    const idx = forced !== null ? this._pickTemplate(entry.videoId, cls.kind, forced) : chooseTemplateIndex(entry.videoId, cls.kind);
    const thumb = await rss.pickThumbnail(entry.videoId, { timeoutMs: this.config.HTTP_TIMEOUT_MS, fetchImpl: this.fetchImpl });
    const item = { ...entry, kind: cls.kind, durationSec: cls.durationSec };
    if (feed.channelName) this.state.channelName = feed.channelName;
    return {
      ok: true,
      kind: cls.kind,
      templateNumber: idx + 1,
      templateCount: templateCount(cls.kind),
      payload: this._buildPayloadFor(item, { templateIndex: idx, thumbnailUrl: thumb, isTest }),
    };
  }

  /**
   * "🧪 TEST" etiketli aynı mesajı duyuru kanalına gönderir; gerçek kayıt oluşturmaz, PING YOK.
   */
  async sendTest({ templateNumber = null, guild = this._guild } = {}) {
    const prev = await this.buildPreview({ templateNumber, guild, isTest: true });
    if (!prev.ok) return prev;
    const ch = await this._resolveChannel(guild, this.config.DISCORD_CHANNEL_ID);
    if (!ch) return { ok: false, code: 'CHANNEL_NOT_FOUND' };
    const sent = await ch.send(prev.payload);
    return { ok: true, channelId: String(ch.id || this.config.DISCORD_CHANNEL_ID), messageId: sent?.id ? String(sent.id) : null };
  }

  async getStatusReport(guild = this._guild) {
    if (guild) {
      this._guild = this._guild || guild;
      this._emojis = resolveEmojis(guild, this.config);
      await this.inspectDiscordChannel(guild);
    }
    const st = this.state;
    const warnings = [];
    if (!this.config.ENABLED) warnings.push('Sistem kapalı (YOUTUBE_ENABLED=false).');
    if (this._verification.warning) warnings.push(this._verification.warning);
    for (const [name, e] of Object.entries(this._emojis || {})) {
      if (!e.ok) warnings.push(`${name === 'yt' ? 'YouTube' : 'Piyade'} emojisi sunucuda doğrulanamadı (${e.reason}); yedek emoji kullanılıyor.`);
    }
    if (!this._channelCheck.found) warnings.push(`Duyuru kanalı bulunamadı (${this.config.DISCORD_CHANNEL_ID}).`);
    else if (!this._channelCheck.ok) warnings.push(`Kanal izin eksiği: ${this._channelCheck.missingPermissions.join(', ')}`);
    if (st.lastPollOk === false) warnings.push(`Son RSS yoklaması başarısız (${st.lastError || 'HATA'}).`);
    if (st.queue.length > 0) warnings.push(`Gönderim kuyruğunda ${st.queue.length} duyuru bekliyor.`);

    return {
      enabled: Boolean(this.config.ENABLED),
      apiKey: Boolean(this.apiKey),
      verification: { ...this._verification },
      channelId: this.channelId,
      channelName: st.channelName,
      lastSource: st.lastSource || null,
      poll: { intervalSec: this.config.POLL_SEC, lastPollAt: st.lastPollAt, lastPollOk: st.lastPollOk, lastError: st.lastError, initializedAt: st.initializedAt },
      seenCount: Object.keys(st.seen).length,
      announcedCount: Object.values(st.seen).filter((r) => r.announced).length,
      queueLength: st.queue.length,
      lastAnnounced: st.lastAnnounced,
      emojis: {
        yt: this._emojis ? { ok: this._emojis.yt.ok, formatted: this._emojis.yt.formatted, reason: this._emojis.yt.reason } : null,
        piyade: this._emojis ? { ok: this._emojis.piyade.ok, formatted: this._emojis.piyade.formatted, reason: this._emojis.piyade.reason } : null,
      },
      channel: { ...this._channelCheck, channelId: this.config.DISCORD_CHANNEL_ID },
      warnings,
    };
  }

  async runManualPoll() {
    return this.pollOnce({ manual: true });
  }
}

function createYoutubeService(options = {}) {
  return new YoutubeIntegrationService(options);
}

const youtubeService = createYoutubeService();

module.exports = { YoutubeIntegrationService, createYoutubeService, youtubeService };
