/**
 * Shopier Sipariş Bildirimi Ana Orkestratör Servisi (src/integrations/shopier/index.js)
 *
 * İki katmanlı (Webhook + 30 sn Yoklama) mimariyi, kalıcı gönderim kuyruğunu,
 * watchdog sağlık izlemesini, saatlik kimliksiz özeti ve /entegrasyon shopier
 * yönetim işlemlerini tek merkezde birleştirir.
 *
 * GÜVENLİK: SHOPIER_TOKEN, webhook sırrı ve müşteri kişisel verileri hiçbir
 * loga, durum çıktısına veya veritabanına yazılmaz.
 */

const { PermissionFlagsBits } = require('discord.js');
const rootConfig = require('../../../config');
const defaultDb = require('../../utils/database');
const { getStaffChannel } = require('../../utils/staffChannels');
const { getMainGuild } = require('../../utils/crossGuild');
const { SHOPIER: defaultShopierConfig, resolveShopierEnv } = require('../../../config/integrations.config');
const { ShopierClient } = require('./client');
const { getOrder } = require('./orders');
const { ShopierStateStore } = require('./state');
const { ensureWebhookSubscriptions } = require('./webhook');
const { ShopierEmojiResolver } = require('./emoji');
const { ShopierNotifier, isShopierCustomId } = require('./notifier');
const { ShopierPoller } = require('./poller');
const {
  buildOrderNotificationPayload,
  buildWatchdogAlertPayload,
  buildSampleTestOrder,
} = require('./format');

const REQUIRED_CHANNEL_PERMS = [
  { flag: PermissionFlagsBits.ViewChannel, key: 'ViewChannel', label: 'Kanalı Görüntüle' },
  { flag: PermissionFlagsBits.SendMessages, key: 'SendMessages', label: 'Mesaj Gönder' },
  { flag: PermissionFlagsBits.EmbedLinks, key: 'EmbedLinks', label: 'Bağlantı Yerleştir' },
  { flag: PermissionFlagsBits.UseExternalEmojis, key: 'UseExternalEmojis', label: 'Harici Emoji Kullan' },
];

class ShopierIntegrationService {
  constructor({
    config = defaultShopierConfig,
    envObj = process.env,
    db = defaultDb,
    fetchImpl = null,
    sleepImpl = null,
    nowFn = () => Date.now(),
    logger = console,
  } = {}) {
    this.config = { ...defaultShopierConfig, ...config };
    this.envObj = envObj;
    this.env = resolveShopierEnv(this.envObj, this.config);
    this.now = nowFn;
    this.logger = logger;

    this.client = new ShopierClient({
      token: this.env.token,
      apiBase: this.config.API_BASE,
      timeoutMs: this.config.HTTP_TIMEOUT_MS,
      maxRetries: this.config.HTTP_MAX_RETRIES,
      fetchImpl,
      sleepImpl,
    });

    this.state = new ShopierStateStore({
      db,
      config: this.config,
      nowFn: this.now,
    });

    this.emojiResolver = new ShopierEmojiResolver({
      config: this.config,
      nowFn: this.now,
    });

    this._hourlyStats = this._createEmptyStats();

    this.notifier = new ShopierNotifier({
      client: this.client,
      state: this.state,
      emojiResolver: this.emojiResolver,
      config: this.config,
      nowFn: this.now,
      logger: this.logger,
      onNotified: (kind) => {
        if (kind === 'order') this._hourlyStats.notifiedOrders += 1;
        else if (kind === 'update') this._hourlyStats.notifiedUpdates += 1;
        else if (kind === 'refund') this._hourlyStats.notifiedRefunds += 1;
      },
      onError: () => {
        this._hourlyStats.notifyErrors += 1;
      },
    });

    this._guild = null;
    this._discordClient = null;
    this._startedAt = null;
    this._lastSuccessfulPollAt = null;

    this._watchdog = {
      alertActive: false,
      lastAlertAt: null,
      lastReason: null,
      lastRecoveredAt: null,
    };

    this._health = {
      token: { checked: false, ok: false, code: 'NOT_CHECKED', checkedAt: null },
      channel: { found: false, ok: false, channelId: this.config.CHANNEL_ID, missingPermissions: [] },
      roles: [],
      roleWarnings: [],
      webhook: {
        active: false,
        url: this.env.webhookUrl,
        source: this.env.webhookUrlSource,
        reason: this.env.webhookDisabledReason,
      },
    };

    this.poller = new ShopierPoller({
      client: this.client,
      state: this.state,
      notifier: this.notifier,
      config: this.config,
      nowFn: this.now,
      logger: this.logger,
      onPollSuccess: () => {
        this._hourlyStats.polls += 1;
        this._hourlyStats.pollOk += 1;
        this._lastSuccessfulPollAt = this.now();
        if (this._watchdog.alertActive) {
          this._notifyWatchdogRecovered().catch(() => {});
        }
      },
      onPollError: ({ isAuth, errCode }) => {
        this._hourlyStats.polls += 1;
        this._hourlyStats.pollErr += 1;
        if (isAuth) {
          this.checkWatchdog({ forceAuthReason: errCode || 'AUTH_ERROR' }).catch(() => {});
        }
      },
    });

    this._timers = {
      queue: null,
      watchdog: null,
      webhookRefresh: null,
      emojiRefresh: null,
      hourlySummary: null,
    };
  }

  _createEmptyStats() {
    return {
      polls: 0,
      pollOk: 0,
      pollErr: 0,
      webhookEvents: 0,
      webhookRejected: 0,
      webhookDuplicates: 0,
      notifiedOrders: 0,
      notifiedUpdates: 0,
      notifiedRefunds: 0,
      notifyErrors: 0,
    };
  }

  /**
   * Çalışma zamanında ortam değişkenleri değiştiyse yeniler.
   */
  refreshEnv(envObj = this.envObj) {
    this.envObj = envObj;
    this.env = resolveShopierEnv(this.envObj, this.config);
    this.client.setToken(this.env.token);
    return this.env;
  }

  /**
   * Webhook imza doğrulaması için geçerli tüm gizli anahtarları döndürür.
   */
  getWebhookVerificationSecrets(eventName = null) {
    return this.state.getVerificationSecrets({
      event: eventName,
      secretOverride: this.env.webhookSecretOverride,
    });
  }

  recordWebhookAccepted() {
    this._hourlyStats.webhookEvents += 1;
  }

  recordWebhookRejected() {
    this._hourlyStats.webhookRejected += 1;
  }

  recordWebhookDuplicate() {
    this._hourlyStats.webhookDuplicates += 1;
  }

  async _resolveChannel(guild, channelId) {
    if (!channelId) return null;
    const id = String(channelId);
    const clientObj = this._discordClient || guild?.client || null;
    if (clientObj?.channels) {
      let ch = clientObj.channels.cache?.get?.(id) || null;
      if (!ch && typeof clientObj.channels.fetch === 'function') {
        ch = await clientObj.channels.fetch(id).catch(() => null);
      }
      if (ch) return ch;
    }
    if (!guild) return null;
    let ch = guild.channels?.cache?.get?.(id) || null;
    if (!ch && typeof guild.channels?.fetch === 'function') {
      ch = await guild.channels.fetch(id).catch(() => null);
    }
    return ch || null;
  }

  async _resolveBotMember(guild) {
    if (!guild) return null;
    if (guild.members?.me) return guild.members.me;
    const botId = this._discordClient?.user?.id || guild.client?.user?.id;
    if (botId && guild.members?.cache?.get) {
      const m = guild.members.cache.get(botId);
      if (m) return m;
    }
    if (botId && typeof guild.members?.fetch === 'function') {
      return guild.members.fetch(botId).catch(() => null);
    }
    return null;
  }

  /**
   * Para emojisi aramasında hem yönetim sunucusunu (öncelikli) hem ana sunucuyu döndürür.
   */
  _collectEmojiGuilds(primaryGuild = this._guild) {
    const clientObj = this._discordClient || primaryGuild?.client || this._guild?.client || null;
    const mgmtGuild = clientObj?.guilds?.cache?.get?.(String(rootConfig.MANAGEMENT_GUILD_ID)) || null;
    const mainGuild = (clientObj && getMainGuild(clientObj, rootConfig.GUILD_ID)) || primaryGuild || this._guild || null;
    const out = [];
    if (mgmtGuild) out.push(mgmtGuild);
    if (mainGuild && !out.includes(mainGuild)) out.push(mainGuild);
    return out;
  }

  /**
   * Kanal erişimi ve 4 zorunlu bot iznini (Görüntüle, Mesaj Gönder, Bağlantı Yerleştir, Harici Emoji) denetler.
   */
  async inspectChannelPermissions(guild) {
    const channelId = String(this.config.CHANNEL_ID);
    const clientObj = this._discordClient || guild?.client || this._guild?.client || null;
    let channel = null;
    if (clientObj && channelId === String(rootConfig.STAFF_CHANNELS?.STORE_NOTIFICATIONS || '')) {
      channel = await getStaffChannel(clientObj, rootConfig, 'STORE_NOTIFICATIONS');
    }
    if (!channel) {
      channel = await this._resolveChannel(guild, channelId);
    }
    if (!channel) {
      const res = {
        found: false,
        ok: false,
        channelId,
        missingPermissions: REQUIRED_CHANNEL_PERMS.map((p) => p.label),
      };
      this._health.channel = res;
      return res;
    }

    const channelGuild = channel.guild || clientObj?.guilds?.cache?.get?.(String(rootConfig.MANAGEMENT_GUILD_ID)) || guild;
    const botMember = await this._resolveBotMember(channelGuild);
    const missing = [];
    if (botMember && typeof channel.permissionsFor === 'function') {
      const perms = channel.permissionsFor(botMember);
      for (const req of REQUIRED_CHANNEL_PERMS) {
        if (!perms || !perms.has?.(req.flag)) {
          missing.push(req.label);
        }
      }
      const mp = this.config.MANAGEMENT_PING || rootConfig.MANAGEMENT_PING || {};
      const storeMode = String(mp.STORE_MODE || 'everyone').toLowerCase();
      if (storeMode === 'everyone' && !perms?.has?.(PermissionFlagsBits.MentionEveryone)) {
        missing.push('@everyone, @here ve Tüm Rolleri Etiketle');
      }
    }

    const res = {
      found: true,
      ok: missing.length === 0,
      channelId,
      missingPermissions: missing,
    };
    this._health.channel = res;
    return res;
  }

  /**
   * Ana sunucudaki düğme yetki rollerini ve yönetim sunucusundaki STORE_MODE etiket hedefini denetler.
   */
  async inspectPingRoles(guild) {
    const clientObj = this._discordClient || guild?.client || this._guild?.client || null;
    const mainGuild = (clientObj && getMainGuild(clientObj, rootConfig.GUILD_ID)) || guild;
    const channel = await this._resolveChannel(guild, this.config.CHANNEL_ID);
    const mgmtGuild =
      channel?.guild ||
      clientObj?.guilds?.cache?.get?.(String(rootConfig.MANAGEMENT_GUILD_ID)) ||
      guild;

    const pingGuildBotMember = await this._resolveBotMember(mgmtGuild);
    let botCanMentionAll = Boolean(pingGuildBotMember?.permissions?.has?.(PermissionFlagsBits.MentionEveryone));
    if (!botCanMentionAll && pingGuildBotMember && channel && typeof channel.permissionsFor === 'function') {
      const chPerms = channel.permissionsFor(pingGuildBotMember);
      botCanMentionAll = Boolean(chPerms?.has?.(PermissionFlagsBits.MentionEveryone));
    }

    const results = [];
    const warnings = [];

    // 1. Ana sunucudaki düğme yetki rolleri (PING_ROLE_IDS)
    const roleIds = Array.isArray(this.config.PING_ROLE_IDS) ? this.config.PING_ROLE_IDS.map(String) : [];
    for (const rId of roleIds) {
      let role = mainGuild?.roles?.cache?.get?.(rId) || null;
      if (!role && typeof mainGuild?.roles?.fetch === 'function') {
        role = await mainGuild.roles.fetch(rId).catch(() => null);
      }
      if (!role) {
        results.push({ id: rId, exists: false, name: null, mentionable: false, canPing: false, scope: 'main_button' });
        warnings.push(`Ana sunucuda düğme yetki rolü bulunamadı: ${rId}`);
        continue;
      }
      results.push({
        id: rId,
        exists: true,
        name: role.name || rId,
        mentionable: Boolean(role.mentionable),
        canPing: true, // Ana sunucu rolleri yalnızca düğme yetkisi içindir
        scope: 'main_button',
      });
    }

    // 2. Yönetim sunucusunda kullanılacak mağaza bildirimi etiketi (MANAGEMENT_PING.STORE_MODE)
    const mp = this.config.MANAGEMENT_PING || rootConfig.MANAGEMENT_PING || {};
    const storeRoles = Array.isArray(mp.STORE_ROLE_IDS) ? mp.STORE_ROLE_IDS.map(String).filter(Boolean) : [];
    const rawMode = String(mp.STORE_MODE || 'everyone').toLowerCase();
    const storeMode =
      rawMode === 'none'
        ? 'none'
        : rawMode === 'roles' || (storeRoles.length > 0 && rawMode !== 'everyone')
          ? 'roles'
          : 'everyone';

    if (storeMode === 'everyone') {
      if (!botCanMentionAll) {
        warnings.push('Yönetim mağaza kanalında @everyone etiketi atılamıyor — Etiketlenemiyor! (MentionEveryone izni eksik)');
      }
      results.push({
        id: '@everyone',
        exists: true,
        name: '@everyone (Yönetim)',
        mentionable: true,
        canPing: botCanMentionAll,
        scope: 'management_ping',
      });
    } else if (storeMode === 'roles') {
      for (const srId of storeRoles) {
        let mRole = mgmtGuild?.roles?.cache?.get?.(srId) || null;
        if (!mRole && typeof mgmtGuild?.roles?.fetch === 'function') {
          mRole = await mgmtGuild.roles.fetch(srId).catch(() => null);
        }
        if (!mRole) {
          results.push({ id: srId, exists: false, name: null, mentionable: false, canPing: false, scope: 'management_ping' });
          warnings.push(`Yönetim sunucusunda mağaza rolü bulunamadı: ${srId}`);
          continue;
        }
        const canPing = Boolean(mRole.mentionable) || botCanMentionAll;
        results.push({
          id: srId,
          exists: true,
          name: `${mRole.name || srId} (Yönetim)`,
          mentionable: Boolean(mRole.mentionable),
          canPing,
          scope: 'management_ping',
        });
        if (!canPing) {
          warnings.push(`Yönetim mağaza rolü etiketlenemiyor: ${mRole.name || srId} (${srId}) — Etiketlenemiyor!`);
        }
      }
    }

    this._health.roles = results;
    this._health.roleWarnings = warnings;
    return { roles: results, warnings, botCanMentionAll };
  }

  /**
   * Shopier token sağlık kontrolü (GET /shop/owner; yanıtın kişisel verileri tamamen atılır).
   */
  async checkTokenHealth() {
    if (!this.env.hasToken) {
      this._health.token = { checked: true, ok: false, code: 'NO_TOKEN', checkedAt: this.now() };
      return this._health.token;
    }
    const res = await this.client.checkHealth();
    this._health.token = {
      checked: true,
      ok: Boolean(res.ok),
      code: res.code || (res.ok ? 'OK' : 'ERROR'),
      checkedAt: this.now(),
    };
    return this._health.token;
  }

  /**
   * Webhook aboneliklerini doğrular / oluşturur (veya forceRecreate ile sıfırdan yeniler).
   */
  async ensureWebhooks({ forceRecreate = false } = {}) {
    if (!this.env.enabled) {
      this._health.webhook = {
        active: false,
        url: null,
        source: this.env.webhookUrlSource,
        reason: 'SHOPIER_TOKEN tanımlı değil.',
      };
      return { ok: false, active: false, reason: 'NO_TOKEN' };
    }

    const res = await ensureWebhookSubscriptions({
      client: this.client,
      state: this.state,
      config: this.config,
      env: this.env,
      logger: this.logger,
      forceRecreate,
    });
    this._health.webhook = {
      active: Boolean(res.active),
      url: res.url || this.env.webhookUrl,
      source: this.env.webhookUrlSource,
      reason: res.reason || null,
      created: res.created || 0,
      deleted: res.deleted || 0,
      kept: res.kept || 0,
    };
    return res;
  }

  /**
   * Bot hazır olduğunda sunucu için Shopier entegrasyonunu başlatır.
   */
  async initForGuild(guild, discordClient = null) {
    this._guild = guild || null;
    this._discordClient = discordClient || guild?.client || null;
    this.notifier.setGuild(this._guild, this._discordClient);
    this._startedAt = this.now();

    // Ortam değişkenlerini tazele (testlerde veya Railway'de başlangıç değerleri)
    this.refreshEnv(this.envObj);

    // Kanal, rol ve emoji kontrollerini her durumda yap (/entegrasyon shopier durum için hazır olsun)
    await this.emojiResolver.resolve(this._collectEmojiGuilds(this._guild));
    const chCheck = await this.inspectChannelPermissions(this._guild);
    const roleCheck = await this.inspectPingRoles(this._guild);

    if (!chCheck.ok) {
      this.logger.warn?.(
        `[SHOPIER UYARI] Bildirim kanalı (${chCheck.channelId}) erişim/izin eksiği: ${chCheck.missingPermissions.join(', ')}.`
      );
    }
    if (roleCheck.warnings.length > 0) {
      this.logger.warn?.(`[SHOPIER UYARI] Rol etiketleme uyarısı: ${roleCheck.warnings.join(' | ')}`);
    }

    if (!this.env.enabled) {
      this.logger.info?.('[SHOPIER] SHOPIER_TOKEN tanımlı değil (veya kapalı); Shopier sipariş bildirimi pasif.');
      return { ok: true, enabled: false };
    }

    // 1. Token sağlık kontrolü (kişisel verisiz)
    const tokenRes = await this.checkTokenHealth();
    if (!tokenRes.ok) {
      this.logger.warn?.(`[SHOPIER UYARI] Token sağlık kontrolü başarısız (${tokenRes.code}).`);
      if (tokenRes.code === 'AUTH_ERROR') {
        await this.checkWatchdog({ forceAuthReason: 'AUTH_ERROR' });
      }
    } else {
      this.logger.info?.('[SHOPIER] Token sağlık kontrolü başarılı.');
    }

    // 2. Webhook aboneliklerini kur/doğrula (başarısızsa bot çökmez, yoklama çalışır)
    await this.ensureWebhooks({ forceRecreate: false });

    // 3. Kapanıştan/yeniden başlatmadan kalan kuyruk + ilk yoklama (kaçan siparişleri yakala)
    await this.notifier.processQueue().catch(() => {});
    await this.poller.pollOnce({ manual: false }).catch(() => {});

    // 4. Zamanlayıcıları başlat
    this._startTimers();

    return {
      ok: true,
      enabled: true,
      tokenOk: tokenRes.ok,
      webhookActive: this._health.webhook.active,
    };
  }

  _startTimers() {
    this._stopTimers();

    // Düzenli yoklama (her POLL_SEC = 30 sn)
    this.poller.start();

    // Kuyruk yeniden deneme döngüsü (her 5 sn yalnızca kuyruk doluysa)
    this._timers.queue = setInterval(() => {
      if (this.state.getQueue().length > 0) {
        this.notifier.processQueue().catch(() => {});
      }
    }, 5_000);
    if (typeof this._timers.queue.unref === 'function') this._timers.queue.unref();

    // Watchdog sağlık kontrolü (her 60 sn)
    const wdInterval = this.config.WATCHDOG?.CHECK_INTERVAL_MS || 60 * 1000;
    this._timers.watchdog = setInterval(() => {
      this.checkWatchdog().catch(() => {});
    }, wdInterval);
    if (typeof this._timers.watchdog.unref === 'function') this._timers.watchdog.unref();

    // Webhook abonelik yenileme / doğrulama (her 6 saatte bir)
    const whInterval = this.config.WEBHOOK_ENSURE_INTERVAL_MS || 6 * 60 * 60 * 1000;
    this._timers.webhookRefresh = setInterval(() => {
      this.ensureWebhooks({ forceRecreate: false }).catch(() => {});
    }, whInterval);
    if (typeof this._timers.webhookRefresh.unref === 'function') this._timers.webhookRefresh.unref();

    // Para emojisi saatlik yenileme (yönetim + ana sunucu emojilerinden arar)
    const emojiInterval = this.config.EMOJI_REFRESH_MS || 60 * 60 * 1000;
    this._timers.emojiRefresh = setInterval(() => {
      const guilds = this._collectEmojiGuilds(this._guild);
      if (guilds.length > 0) {
        this.emojiResolver.resolve(guilds).catch(() => {});
      }
    }, emojiInterval);
    if (typeof this._timers.emojiRefresh.unref === 'function') this._timers.emojiRefresh.unref();

    // Saatlik kimliksiz konsol özeti
    this._timers.hourlySummary = setInterval(() => {
      this.logHourlySummary();
    }, 60 * 60 * 1000);
    if (typeof this._timers.hourlySummary.unref === 'function') this._timers.hourlySummary.unref();
  }

  _stopTimers() {
    this.poller.stop();
    for (const key of Object.keys(this._timers)) {
      if (this._timers[key]) {
        clearInterval(this._timers[key]);
        this._timers[key] = null;
      }
    }
  }

  /**
   * Arka planda geçerli bir Shopier webhook olayını işler.
   * - order.created: GET /orders/{id} ile API'den yetkili veriyi tekrar çeker;
   *   geçici API hatasında payload verisiyle devam edip fromPayload=true işaretler.
   * - order.fulfilled: mevcut siparişi günceller (yeni ping yok).
   * - refund.requested: iade bildirimi kuyruğa alınır.
   */
  async handleIncomingWebhookEvent({ event, webhookId = null, payload = {}, receivedAt = this.now() } = {}) {
    const ev = String(event || '').trim();
    const now = receivedAt || this.now();

    if (ev === 'order.created' || ev === 'order.fulfilled') {
      const orderId = payload?.id ? String(payload.id).trim() : null;
      if (!orderId) {
        return { ok: false, reason: 'MISSING_ORDER_ID' };
      }

      // 1. Yetkili veriyi API'den tekrar çek (imza yanında ikinci doğrulama); geçici hatada payload yedeği kullan
      let orderObj = null;
      let fromPayload = false;
      if (this.client.hasToken()) {
        try {
          orderObj = await getOrder(this.client, orderId);
        } catch {
          orderObj = null;
        }
      }
      if (!orderObj) {
        orderObj = { ...payload, id: orderId, _fromPayload: true };
        fromPayload = true;
      }

      this.state.cacheTransientOrder(orderObj);

      // Eğer ilk kurulum daha tamamlanmamışken webhook geldiyse kurulumu işaretle ki yeni sipariş kaçmasın
      if (!this.state.isInitialized()) {
        this.state.markInitialized(now);
      }

      let queuedKind = null;
      await this.state.withOrderLock(orderId, async () => {
        const existing = this.state.getOrderRecord(orderId);
        if (ev === 'order.created') {
          if (!existing || (!existing.messageId && existing.notifiedKind !== 'baseline')) {
            const enq = this.state.enqueueNotification({ orderId, kind: 'order', now });
            if (enq.enqueued) queuedKind = 'order';
          } else if (existing.messageId && this.state.hasOrderChanged(orderId, orderObj)) {
            const enq = this.state.enqueueNotification({ orderId, kind: 'update', now });
            if (enq.enqueued) queuedKind = 'update';
          }
        } else if (ev === 'order.fulfilled') {
          if (existing?.messageId && this.state.hasOrderChanged(orderId, orderObj)) {
            const enq = this.state.enqueueNotification({ orderId, kind: 'update', now });
            if (enq.enqueued) queuedKind = 'update';
          }
        }
      });

      await this.notifier.processQueue();
      return { ok: true, event: ev, orderId, webhookId, fromPayload, queuedKind };
    }

    if (ev === 'refund.requested') {
      const orderId = payload?.orderId ? String(payload.orderId).trim() : null;
      const refundId = payload?.id ? String(payload.id).trim() : null;
      if (!orderId) {
        return { ok: false, reason: 'MISSING_REFUND_ORDER_ID' };
      }

      this.state.cacheTransientRefund(orderId, { ...payload, orderId });
      const enq = this.state.enqueueNotification({
        orderId,
        kind: 'refund',
        refundId,
        refundTotal: payload?.total,
        refundCurrency: payload?.currency || 'TRY',
        refundStatus: payload?.status || 'pending',
        now,
      });

      await this.notifier.processQueue();
      return { ok: true, event: ev, orderId, refundId, webhookId, enqueued: enq.enqueued };
    }

    return { ok: true, event: ev, ignored: true };
  }

  /**
   * Watchdog denetimi: NO_POLL_ALERT_MIN dakikadır başarılı yoklama yoksa veya AuthError oluştuysa
   * ALERT_CHANNEL_ID (yönetim AUDIT_LOG) kanalına turuncu uyarı gönderir (30 dk cooldown).
   */
  async checkWatchdog({ forceAuthReason = null } = {}) {
    if (!this.env.enabled) return { alerted: false, reason: 'DISABLED' };
    const now = this.now();
    const noPollMs = Math.max(1, Number(this.config.WATCHDOG?.NO_POLL_ALERT_MIN) || 5) * 60 * 1000;
    const cooldownMs = Math.max(1, Number(this.config.WATCHDOG?.ALERT_COOLDOWN_MIN) || 30) * 60 * 1000;

    const st = this.state.getState();
    const refGoodTs = this._lastSuccessfulPollAt || (st.lastPollOk ? st.lastPollAt : null) || this._startedAt || now;
    const overdue = now - refGoodTs >= noPollMs;

    let brokenReason = null;
    if (forceAuthReason) {
      brokenReason = forceAuthReason;
    } else if (overdue) {
      brokenReason = st.lastError || 'POLL_TIMEOUT';
    }

    if (!brokenReason) {
      return { alerted: false, healthy: true };
    }

    if (this._watchdog.lastAlertAt && now - this._watchdog.lastAlertAt < cooldownMs) {
      this._watchdog.alertActive = true;
      this._watchdog.lastReason = brokenReason;
      return { alerted: false, cooldown: true, reason: brokenReason };
    }

    this._watchdog.alertActive = true;
    this._watchdog.lastAlertAt = now;
    this._watchdog.lastReason = brokenReason;

    const payload = buildWatchdogAlertPayload({
      reason: brokenReason,
      isRecovered: false,
      config: this.config,
    });
    const alertCh = await this._resolveChannel(this._guild, this.config.ALERT_CHANNEL_ID || this.config.CHANNEL_ID);
    if (alertCh && typeof alertCh.send === 'function') {
      await alertCh.send(payload).catch(() => {});
    } else {
      this.logger.warn?.(`[SHOPIER WATCHDOG] Shopier bağlantısı bozuk (${brokenReason}).`);
    }

    return { alerted: true, reason: brokenReason };
  }

  async _notifyWatchdogRecovered() {
    this._watchdog.alertActive = false;
    this._watchdog.lastReason = null;
    this._watchdog.lastRecoveredAt = this.now();

    const payload = buildWatchdogAlertPayload({
      isRecovered: true,
      config: this.config,
    });
    const alertCh = await this._resolveChannel(this._guild, this.config.ALERT_CHANNEL_ID || this.config.CHANNEL_ID);
    if (alertCh && typeof alertCh.send === 'function') {
      await alertCh.send(payload).catch(() => {});
    }
    this.logger.info?.('[SHOPIER WATCHDOG] Shopier bağlantısı düzeldi.');
  }

  /**
   * Saatlik kimliksiz ve kişisel-verisiz konsol özeti (token/sır/müşteri bilgisi ASLA yok).
   */
  logHourlySummary() {
    const s = this._hourlyStats;
    const queueLen = this.state.getQueue().length;
    this.logger.info?.(
      `[SHOPIER ÖZET] yoklama=${s.pollOk}/${s.polls} (hata=${s.pollErr}) | webhookOlay=${s.webhookEvents} (red=${s.webhookRejected}, yineleme=${s.webhookDuplicates}) | bildirim(siparis=${s.notifiedOrders}, guncelleme=${s.notifiedUpdates}, iade=${s.notifiedRefunds}) | kuyruk=${queueLen} | gonderimHatasi=${s.notifyErrors}`
    );
    this._hourlyStats = this._createEmptyStats();
  }

  // =========================================================================
  // /entegrasyon shopier KOMUT YARDIMCILARI
  // =========================================================================

  /**
   * /entegrasyon shopier durum için kapsamlı ama gizli-bilgisiz ve kişisel-verisiz durum raporu üretir.
   */
  async getStatusReport(guild = this._guild) {
    const targetGuild = guild || this._guild;
    if (targetGuild) {
      await this.emojiResolver.resolve(this._collectEmojiGuilds(targetGuild));
      await this.inspectChannelPermissions(targetGuild);
      await this.inspectPingRoles(targetGuild);
    }
    if (this.env.hasToken && !this._health.token.checked) {
      await this.checkTokenHealth();
    }

    const summary = this.state.getSafeSummary();
    const warnings = [...(this._health.roleWarnings || [])];
    if (!this.env.hasToken) {
      warnings.push('SHOPIER_TOKEN ortam değişkeni tanımlı değil.');
    } else if (this._health.token.checked && !this._health.token.ok) {
      warnings.push(`Token sağlık kontrolü başarısız (${this._health.token.code}).`);
    }
    if (!this._health.channel.found) {
      warnings.push(`Bildirim kanalı bulunamadı (${this.config.CHANNEL_ID}).`);
    } else if (!this._health.channel.ok) {
      warnings.push(`Kanal izin eksiği: ${this._health.channel.missingPermissions.join(', ')}`);
    }
    if (this._watchdog.alertActive) {
      warnings.push(`Aktif bağlantı uyarısı: ${this._watchdog.lastReason || 'POLL_TIMEOUT'}`);
    }
    if (summary.queueLength > 0) {
      warnings.push(`Gönderim kuyruğunda bekleyen ${summary.queueLength} bildirim var.`);
    }

    return {
      enabled: this.env.enabled,
      hasToken: this.env.hasToken,
      tokenHealth: { ...this._health.token },
      poll: {
        intervalSec: this.config.POLL_SEC,
        initializedAt: summary.initializedAt,
        lastPollAt: summary.lastPollAt,
        lastPollOk: summary.lastPollOk,
        lastError: summary.lastError,
      },
      webhook: {
        active: Boolean(this._health.webhook.active),
        url: this._health.webhook.url || summary.webhook.url || null,
        urlSource: this.env.webhookUrlSource,
        reason: this._health.webhook.reason || (!this._health.webhook.active ? this.env.webhookDisabledReason : null),
        lastEventAt: summary.webhook.lastEventAt,
        subscriptions: summary.webhook.subscriptions,
      },
      queueLength: summary.queueLength,
      totalTrackedOrders: summary.totalTrackedOrders,
      recentOrders: summary.recentOrders,
      emoji: this.emojiResolver.getStatus(),
      channel: { ...this._health.channel },
      roles: this._health.roles.map((r) => ({ ...r })),
      watchdog: { ...this._watchdog },
      warnings,
    };
  }

  /**
   * /entegrasyon shopier test: kanala açıkça "🧪 TEST" etiketli sarı örnek bildirim atar.
   * Gerçek sipariş kaydı OLUŞTURMAZ, düğmeler devre dışıdır.
   */
  async sendTestNotification(guild = this._guild, { pingRoles = false } = {}) {
    const targetGuild = guild || this._guild;
    const channel = await this._resolveChannel(targetGuild, this.config.CHANNEL_ID);
    if (!channel || typeof channel.send !== 'function') {
      return { ok: false, code: 'CHANNEL_NOT_FOUND' };
    }

    if (targetGuild) {
      await this.emojiResolver.resolve(this._collectEmojiGuilds(targetGuild));
    }

    const sampleOrder = buildSampleTestOrder(this.now());
    const payload = buildOrderNotificationPayload({
      order: sampleOrder,
      record: null,
      moneyEmoji: this.emojiResolver.getEmoji(),
      config: this.config,
      isTest: true,
      testPing: Boolean(pingRoles),
    });

    const sent = await channel.send(payload);
    return {
      ok: true,
      channelId: String(channel.id || this.config.CHANNEL_ID),
      messageId: sent?.id ? String(sent.id) : null,
      pinged: Boolean(pingRoles),
    };
  }

  /**
   * /entegrasyon shopier yoklama: yoklamayı hemen çalıştırır.
   */
  async runManualPoll() {
    if (!this.env.enabled) {
      return { ok: false, errorCode: 'DISABLED', newOrders: 0, updates: 0, refunds: 0 };
    }
    return this.poller.pollOnce({ manual: true });
  }

  /**
   * /entegrasyon shopier webhook-yenile: mevcut abonelikleri silip yeniden oluşturur (sır dönmez).
   */
  async refreshWebhooks() {
    const res = await this.ensureWebhooks({ forceRecreate: true });
    return {
      ok: Boolean(res.ok),
      active: Boolean(res.active),
      url: res.url || null,
      reason: res.reason || null,
      created: res.created || 0,
      deleted: res.deleted || 0,
      kept: res.kept || 0,
    };
  }

  async handleButton(interaction) {
    return this.notifier.handleButton(interaction);
  }

  shutdown() {
    this._stopTimers();
  }
}

function createShopierService(options = {}) {
  return new ShopierIntegrationService(options);
}

// Botun tekil üretim servisi
const shopierService = createShopierService();

module.exports = {
  ShopierIntegrationService,
  createShopierService,
  shopierService,
  isShopierCustomId,
};
