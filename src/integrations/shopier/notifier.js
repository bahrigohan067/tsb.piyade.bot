/**
 * Shopier Discord Bildirim Gönderici, Kalıcı Kuyruk İşleyici ve Düğme Yöneticisi
 * (src/integrations/shopier/notifier.js)
 *
 * - Her bildirim önce kalıcı kuyruğa (shopierState.queue) yazılır, sonra gönderilir.
 * - Aynı sipariş için asla iki ana mesaj gönderilmez (sipariş kilidi + gönderim öncesi messageId kontrolü).
 * - Discord 429 (Retry-After), 5xx ve ağ hatalarında RETRY.BACKOFF_MS ile yeniden dener; bot yeniden başlasa da sürer.
 * - Kalıcı kanal/izin hatalarında (50013/50001/10003/kanal yok) ALERT_CHANNEL_ID'ye kişisel verisiz uyarı atar
 *   ve 24 saat boyunca kuyrukta denemeye devam eder.
 * - Claim / Bırak / Tamamlandı butonları customId + veritabanı ile yeniden başlatma sonrası da eksiksiz çalışır.
 */

const { EmbedBuilder, MessageFlags } = require('discord.js');
const rootConfig = require('../../../config');
const { getMainGuild, getMainMember, userHasAnyMainRole } = require('../../utils/crossGuild');
const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');
const { getOrder } = require('./orders');
const { parseShopierDateMs } = require('./orders');
const {
  buildOrderNotificationPayload,
  buildRefundNotificationPayload,
  buildPermanentSendErrorPayload,
  buildOrderActionRow,
  sanitizeShopierUserText,
} = require('./format');

const SHOPIER_CUSTOM_ID_PREFIXES = ['shop_claim:', 'shop_unclaim:', 'shop_done:'];
const PERMANENT_DISCORD_ERROR_CODES = new Set([50013, 50001, 10003, 10004]);

function isShopierCustomId(customId) {
  if (typeof customId !== 'string') return false;
  return SHOPIER_CUSTOM_ID_PREFIXES.some((p) => customId.startsWith(p));
}

/**
 * Discord hatasının kalıcı kanal/izin hatası mı yoksa geçici hız sınırı/ağ hatası mı olduğunu sınıflandırır.
 */
function classifyDiscordError(err) {
  const code = Number(err?.code);
  const status = Number(err?.status || err?.httpStatus);
  if (PERMANENT_DISCORD_ERROR_CODES.has(code) || err?.code === 'CHANNEL_NOT_FOUND') {
    return {
      permanent: true,
      code: err?.code ? `DISCORD_${err.code}` : 'CHANNEL_NOT_FOUND',
      retryAfterMs: null,
    };
  }
  if (status === 429 || err?.code === 'RATE_LIMITED') {
    const rawRetry =
      err?.retryAfter ??
      err?.rawError?.retry_after ??
      err?.data?.retry_after ??
      null;
    const retryMs =
      typeof rawRetry === 'number' && Number.isFinite(rawRetry) && rawRetry > 0
        ? rawRetry > 1000
          ? Math.ceil(rawRetry)
          : Math.ceil(rawRetry * 1000)
        : 5_000;
    return {
      permanent: false,
      code: 'DISCORD_429',
      retryAfterMs: Math.min(120_000, Math.max(500, retryMs)),
    };
  }
  return {
    permanent: false,
    code: status ? `DISCORD_HTTP_${status}` : code ? `DISCORD_${code}` : 'DISCORD_SEND_ERROR',
    retryAfterMs: null,
  };
}

class ShopierNotifier {
  constructor({
    client,
    state,
    emojiResolver,
    config = defaultShopierConfig,
    nowFn = () => Date.now(),
    logger = console,
    onNotified = null,
    onError = null,
  } = {}) {
    this.shopierClient = client;
    this.state = state;
    this.emojiResolver = emojiResolver;
    this.config = config;
    this.now = nowFn;
    this.logger = logger;
    this.onNotified = onNotified;
    this.onError = onError;

    this._guild = null;
    this._draining = false;
  }

  setGuild(guild, client = null) {
    this._guild = guild || null;
    this._client = client || guild?.client || null;
  }

  async _resolveChannel(channelId) {
    if (!channelId) return null;
    const id = String(channelId);
    const clientObj = this._client || this._guild?.client || null;
    if (clientObj?.channels) {
      let ch = clientObj.channels.cache?.get?.(id) || null;
      if (!ch && typeof clientObj.channels.fetch === 'function') {
        ch = await clientObj.channels.fetch(id).catch(() => null);
      }
      if (ch && typeof ch.send === 'function') return ch;
    }
    if (!this._guild) return null;
    let ch = this._guild.channels?.cache?.get?.(id) || null;
    if (!ch && typeof this._guild.channels?.fetch === 'function') {
      ch = await this._guild.channels.fetch(id).catch(() => null);
    }
    return ch && typeof ch.send === 'function' ? ch : null;
  }

  async _resolveMemberDisplayName(userId) {
    if (!userId) return null;
    const uid = String(userId);
    const clientObj = this._client || this._guild?.client || null;
    const mainGuild = (clientObj && getMainGuild(clientObj, rootConfig.GUILD_ID)) || this._guild;
    if (!mainGuild) return 'Yetkili';
    let member = mainGuild.members?.cache?.get?.(uid) || null;
    if (!member && typeof mainGuild.members?.fetch === 'function') {
      member = await mainGuild.members.fetch(uid).catch(() => null);
    }
    return member?.displayName || member?.user?.globalName || member?.user?.username || 'Yetkili';
  }

  /**
   * Gönderim için sipariş nesnesini RAM önbelleğinden veya Shopier API'den temin eder.
   */
  async _resolveOrderObject(orderId, { preferFreshApi = false } = {}) {
    const cached = this.state.getTransientOrder(orderId);
    if (!preferFreshApi && cached) {
      return cached;
    }
    if (this.shopierClient && this.shopierClient.hasToken()) {
      try {
        const fresh = await getOrder(this.shopierClient, orderId);
        if (fresh) {
          this.state.cacheTransientOrder(fresh);
          return fresh;
        }
      } catch (err) {
        if (cached) return cached;
        throw err;
      }
    }
    return cached || null;
  }

  /**
   * Kalıcı hata uyarısını ALERT_CHANNEL_ID'ye (veya konsola) KİŞİSEL VERİ OLMADAN gönderir.
   */
  async _sendPermanentErrorAlert(item, errorCode) {
    const rec = this.state.getOrderRecord(item.orderId);
    const transient = this.state.getTransientOrder(item.orderId);
    const payload = buildPermanentSendErrorPayload({
      orderId: item.orderId,
      total: rec?.total ?? transient?.totals?.total ?? item.refundTotal ?? null,
      currency: rec?.currency ?? transient?.currency ?? item.refundCurrency ?? 'TRY',
      errorCode,
      config: this.config,
    });
    const alertChannelId = this.config.ALERT_CHANNEL_ID || this.config.CHANNEL_ID;
    const alertCh = alertChannelId && alertChannelId !== this.config.CHANNEL_ID
      ? await this._resolveChannel(alertChannelId)
      : null;

    if (alertCh) {
      try {
        await alertCh.send(payload);
        return true;
      } catch {
        // Alert kanalı da başarısızsa konsola kimliksiz/kişisel-verisiz uyarı düş
      }
    }
    this.logger.warn?.(
      `[SHOPIER] Sipariş bildirimi gönderilemedi (kod=${errorCode}, siparis=#${item.orderId}).`
    );
    return false;
  }

  /**
   * Kuyruktaki vadesi gelmiş tüm bildirimleri sırayla işler (üst üste binmez).
   */
  async processQueue() {
    if (this._draining) return { processed: 0, skipped: true };
    if (!this._guild) return { processed: 0, skipped: true };
    this._draining = true;

    let processed = 0;
    try {
      const dueItems = this.state.getDueQueueItems(this.now());
      for (const snapshotItem of dueItems) {
        await this._processSingleQueueItem(snapshotItem);
        processed += 1;
      }
    } finally {
      this._draining = false;
    }
    return { processed, skipped: false };
  }

  async _processSingleQueueItem(item) {
    const matchFn = (q) =>
      q.orderId === item.orderId &&
      q.kind === item.kind &&
      String(q.refundId || '') === String(item.refundId || '');

    return this.state.withOrderLock(item.orderId, async () => {
      const now = this.now();
      const current = this.state.getQueue().find(matchFn);
      if (!current) return; // Başka bir yol zaten tüketmiş olabilir

      try {
        if (current.kind === 'order') {
          await this._deliverNewOrderLocked(current, now);
        } else if (current.kind === 'update') {
          await this._deliverOrderUpdateLocked(current, now);
        } else if (current.kind === 'refund') {
          await this._deliverRefundLocked(current, now);
        }
        this.state.removeQueueItem(matchFn);
      } catch (err) {
        this.onError?.();
        const cls = classifyDiscordError(err);
        const attempts = (current.attempts || 0) + 1;

        if (cls.permanent) {
          // Kalıcı hata: uyarıyı bir kez gönder, 24 saat boyunca denemeye devam et!
          let permanentAlertSent = Boolean(current.permanentAlertSent);
          if (!permanentAlertSent) {
            await this._sendPermanentErrorAlert(current, cls.code);
            permanentAlertSent = true;
          }
          const maxPermMs = this.config.RETRY?.PERMANENT_ERROR_RETRY_MS || 24 * 60 * 60 * 1000;
          if (now - (current.firstEnqueuedAt || now) >= maxPermMs) {
            this.logger.warn?.(
              `[SHOPIER] 24 saat kalıcı hata süresi doldu; kuyruk öğesi bırakıldı (siparis=#${current.orderId}, tur=${current.kind}, kod=${cls.code}).`
            );
            this.state.removeQueueItem(matchFn);
            return;
          }
          const retryGap = this.config.RETRY?.PERMANENT_RETRY_INTERVAL_MS || 5 * 60 * 1000;
          this.state.updateQueueItem(matchFn, {
            attempts,
            nextAt: now + retryGap,
            lastErrorCode: cls.code,
            permanentAlertSent,
          });
          return;
        }

        // Geçici hata (429 / 5xx / ağ): BACKOFF_MS ile yeniden planla (bot yeniden başlasa da kuyrukta kalır)
        const backoffs = Array.isArray(this.config.RETRY?.BACKOFF_MS) && this.config.RETRY.BACKOFF_MS.length > 0
          ? this.config.RETRY.BACKOFF_MS
          : [500, 1000, 2000, 4000, 8000, 15000, 30000, 60000];
        const delayMs = cls.retryAfterMs || backoffs[Math.min(attempts - 1, backoffs.length - 1)];
        this.state.updateQueueItem(matchFn, {
          attempts,
          nextAt: now + delayMs,
          lastErrorCode: cls.code,
        });
      }
    });
  }

  /**
   * Yeni sipariş ana mesajını gönderir. Çift ana mesajı önlemek için kilit içinde messageId kontrolü yapar.
   */
  async _deliverNewOrderLocked(item, now) {
    const existing = this.state.getOrderRecord(item.orderId);
    if (existing && (existing.messageId || existing.notifiedKind === 'baseline')) {
      return; // Zaten bildirildi veya baseline -> sessizce kuyruktan çıkar
    }

    const order = await this._resolveOrderObject(item.orderId, { preferFreshApi: false });
    if (!order) {
      const e = new Error('Sipariş verisi temin edilemedi.');
      e.code = 'ORDER_FETCH_FAILED';
      throw e;
    }

    const channel = await this._resolveChannel(this.config.CHANNEL_ID);
    if (!channel) {
      const e = new Error('Sipariş bildirim kanalı bulunamadı.');
      e.code = 'CHANNEL_NOT_FOUND';
      throw e;
    }

    const payload = buildOrderNotificationPayload({
      order,
      record: existing,
      moneyEmoji: this.emojiResolver ? this.emojiResolver.getEmoji() : this.config.EMOJI_FALLBACK,
      config: this.config,
    });

    const sent = await channel.send(payload);
    const createdMs = parseShopierDateMs(order.dateCreated) || now;
    const isPaid = String(order.paymentStatus || '').toLowerCase() === 'paid';

    this.state.upsertOrderRecord(item.orderId, {
      firstSeenAt: existing?.firstSeenAt || now,
      notifiedAt: now,
      notifiedKind: 'notified',
      messageId: sent?.id ? String(sent.id) : null,
      channelId: String(channel.id || this.config.CHANNEL_ID),
      status: order.status ? String(order.status) : null,
      paymentStatus: order.paymentStatus ? String(order.paymentStatus) : null,
      total: order.totals?.total !== undefined && order.totals?.total !== null ? String(order.totals.total) : null,
      currency: order.currency ? String(order.currency) : 'TRY',
      paidReplySent: isPaid,
      fromPayload: Boolean(order._fromPayload),
      orderCreatedAt: createdMs,
    });

    this.onNotified?.('order');
  }

  /**
   * Ödeme durumu veya sipariş durumu değişen mevcut bildirimi DÜZENLER (yeni ping YOK).
   * Ödeme durumu 'paid' olduysa altına tek satırlık pingsiz "✅ Ödeme alındı" yanıtı atar.
   */
  async _deliverOrderUpdateLocked(item, now) {
    const rec = this.state.getOrderRecord(item.orderId);
    if (!rec || !rec.messageId) return;

    const order = await this._resolveOrderObject(item.orderId, { preferFreshApi: false });
    if (!order) return;

    let channel = await this._resolveChannel(rec.channelId || this.config.CHANNEL_ID);
    if (!channel && rec.channelId && String(rec.channelId) !== String(this.config.CHANNEL_ID)) {
      // Eski ana sunucu kanalı silindiyse state güncellenir ama sonsuz hata döngüsüne girilmez
      const currentCh = await this._resolveChannel(this.config.CHANNEL_ID);
      if (currentCh) {
        this.state.upsertOrderRecord(item.orderId, {
          status: order.status ? String(order.status) : rec.status,
          paymentStatus: order.paymentStatus ? String(order.paymentStatus) : rec.paymentStatus,
          fromPayload: false,
        });
        return;
      }
    }
    if (!channel) {
      const e = new Error('Sipariş kanalı bulunamadı.');
      e.code = 'CHANNEL_NOT_FOUND';
      throw e;
    }

    let msg = null;
    if (typeof channel.messages?.fetch === 'function') {
      msg = await channel.messages.fetch(rec.messageId).catch(() => null);
    }
    if (!msg || typeof msg.edit !== 'function') {
      // Mesaj silinmişse durumu güncelleyip yeni ping atmadan çık
      this.state.upsertOrderRecord(item.orderId, {
        status: order.status ? String(order.status) : rec.status,
        paymentStatus: order.paymentStatus ? String(order.paymentStatus) : rec.paymentStatus,
        fromPayload: false,
      });
      return;
    }

    const claimedByName = rec.claimedBy ? await this._resolveMemberDisplayName(rec.claimedBy) : null;
    const completedByName = rec.completedBy ? await this._resolveMemberDisplayName(rec.completedBy) : null;

    const nextPayload = buildOrderNotificationPayload({
      order,
      record: rec,
      moneyEmoji: this.emojiResolver ? this.emojiResolver.getEmoji() : this.config.EMOJI_FALLBACK,
      config: this.config,
      claimedByName,
      completedByName,
    });

    // Düzenlemede yeni ping ASLA yok: mevcut content'i koru (veya pingsiz tut), allowedMentions boş!
    await msg.edit({
      embeds: nextPayload.embeds,
      components: nextPayload.components,
      allowedMentions: { roles: [], users: [], parse: [] },
    });

    const prevPay = String(rec.paymentStatus || '').toLowerCase();
    const nextPay = String(order.paymentStatus || '').toLowerCase();
    let paidReplySent = Boolean(rec.paidReplySent);

    if (prevPay !== 'paid' && nextPay === 'paid' && !paidReplySent) {
      if (typeof msg.reply === 'function') {
        await msg
          .reply({
            content: '✅ Ödeme alındı',
            allowedMentions: { roles: [], users: [], parse: [], repliedUser: false },
          })
          .catch(() => {});
      }
      paidReplySent = true;
    }

    this.state.upsertOrderRecord(item.orderId, {
      status: order.status ? String(order.status) : rec.status,
      paymentStatus: order.paymentStatus ? String(order.paymentStatus) : rec.paymentStatus,
      total: order.totals?.total !== undefined && order.totals?.total !== null ? String(order.totals.total) : rec.total,
      currency: order.currency ? String(order.currency) : rec.currency,
      paidReplySent,
      fromPayload: Boolean(order._fromPayload),
    });

    this.onNotified?.('update');
  }

  /**
   * İade talebi (refund.requested) için turuncu embed gönderir (sipariş mesajı varsa yanıt olarak).
   */
  async _deliverRefundLocked(item, now) {
    const rec = this.state.getOrderRecord(item.orderId);
    if (rec) {
      if (item.refundId && Array.isArray(rec.refundIds) && rec.refundIds.includes(item.refundId)) {
        return;
      }
      if (!item.refundId && rec.refundNotified) {
        return;
      }
    }

    const cachedRefund = this.state.getTransientRefund(item.orderId, item.refundId || 'latest');
    const order = await this._resolveOrderObject(item.orderId, { preferFreshApi: false }).catch(() => null);

    let refund = cachedRefund;
    if (!refund && order && Array.isArray(order.refunds) && order.refunds.length > 0) {
      refund = item.refundId
        ? order.refunds.find((r) => String(r?.id) === String(item.refundId)) || order.refunds[order.refunds.length - 1]
        : order.refunds[order.refunds.length - 1];
    }
    if (!refund) {
      refund = {
        id: item.refundId || null,
        orderId: item.orderId,
        total: item.refundTotal ?? rec?.total ?? '0.00',
        currency: item.refundCurrency ?? rec?.currency ?? 'TRY',
        status: item.refundStatus || 'pending',
        dateCreated: new Date(now).toISOString(),
      };
    }

    let channel = await this._resolveChannel(rec?.channelId || this.config.CHANNEL_ID);
    if (!channel && rec?.channelId && String(rec.channelId) !== String(this.config.CHANNEL_ID)) {
      // Eski sipariş kanalı silinmişse iade bildirimini yeni STORE_NOTIFICATIONS kanalına düşür
      channel = await this._resolveChannel(this.config.CHANNEL_ID);
    }
    if (!channel) {
      const e = new Error('Sipariş kanalı bulunamadı.');
      e.code = 'CHANNEL_NOT_FOUND';
      throw e;
    }

    const payload = buildRefundNotificationPayload({ refund, order, config: this.config });

    let sent = false;
    if (rec?.messageId && typeof channel.messages?.fetch === 'function') {
      const origMsg = await channel.messages.fetch(rec.messageId).catch(() => null);
      if (origMsg && typeof origMsg.reply === 'function') {
        await origMsg.reply({
          ...payload,
          allowedMentions: {
            ...payload.allowedMentions,
            repliedUser: false,
          },
        });
        sent = true;
      }
    }
    if (!sent) {
      await channel.send(payload);
    }

    const prevRefundIds = Array.isArray(rec?.refundIds) ? [...rec.refundIds] : [];
    if (item.refundId && !prevRefundIds.includes(item.refundId)) {
      prevRefundIds.push(item.refundId);
    }
    this.state.upsertOrderRecord(item.orderId, {
      refundNotified: true,
      refundIds: prevRefundIds,
    });

    this.onNotified?.('refund');
  }

  // =========================================================================
  // CLAIM / BIRAK / TAMAMLANDI BUTON ETKİLEŞİMLERİ
  // =========================================================================

  _isAuthorizedStaff(member) {
    if (!member?.roles?.cache) return false;
    const allowed = new Set([
      ...(this.config.PING_ROLE_IDS || []).map(String),
      ...(rootConfig.ROLES?.DEVELOPER ? [String(rootConfig.ROLES.DEVELOPER)] : []),
    ]);
    for (const roleId of allowed) {
      if (member.roles.cache.has(roleId)) return true;
    }
    return false;
  }

  _isDeveloper(member) {
    const devId = rootConfig.ROLES?.DEVELOPER ? String(rootConfig.ROLES.DEVELOPER) : null;
    return Boolean(devId && member?.roles?.cache?.has?.(devId));
  }

  /**
   * Mevcut Discord embed'i üzerinden (yeniden başlatma sonrası da eksiksiz çalışır)
   * İlgilenen / Tamamlandı alanlarını ve rengi günceller.
   */
  _rebuildEmbedForButtonAction(message, { action, memberName, completedAt }) {
    const existingRaw = message?.embeds?.[0];
    const embed = existingRaw
      ? EmbedBuilder.from(existingRaw)
      : new EmbedBuilder().setTitle('Sipariş Bildirimi').setFooter({ text: 'Piyade World • Shopier Sipariş' });

    const safeName = sanitizeShopierUserText(memberName || 'Yetkili', 64);
    const json = embed.toJSON();
    const cleanedFields = (json.fields || []).filter(
      (f) => f.name !== '🙋 İlgilenen' && f.name !== '✅ Sipariş İşlendi'
    );

    if (action === 'claim') {
      embed.setColor(this.config.EMBED_COLOR);
      cleanedFields.push({ name: '🙋 İlgilenen', value: safeName, inline: true });
    } else if (action === 'unclaim') {
      embed.setColor(this.config.EMBED_COLOR);
    } else if (action === 'done') {
      const unix = Math.floor((completedAt || this.now()) / 1000);
      embed.setColor(this.config.DONE_COLOR);
      cleanedFields.push({
        name: '✅ Sipariş İşlendi',
        value: `✅ Tamamlandı • ${safeName} • <t:${unix}:R>`,
        inline: false,
      });
    }

    embed.setFields(cleanedFields);
    return embed;
  }

  async handleButton(interaction) {
    const cid = String(interaction?.customId || '');
    const sepIdx = cid.indexOf(':');
    if (sepIdx === -1) return null;

    const prefix = cid.slice(0, sepIdx);
    const orderId = cid.slice(sepIdx + 1).trim();

    if (orderId === 'test') {
      return interaction.reply({
        content: '🧪 Bu bir test bildirimidir; düğmeler devre dışıdır.',
        flags: MessageFlags.Ephemeral,
      });
    }

    // K1 & K2: Yönetim sunucusundaki düğme yetkisi ve kullanıcı bilgisi ANA sunucudan okunur
    const userId = String(interaction.user?.id || '');
    const clientObj = interaction.client || this._client || this._guild?.client || null;
    const allowedRoleIds = [
      ...(this.config.PING_ROLE_IDS || []).map(String),
      ...(rootConfig.ROLES?.DEVELOPER ? [String(rootConfig.ROLES.DEVELOPER)] : []),
    ];
    const hasMainGuild = Boolean(clientObj && getMainGuild(clientObj, rootConfig.GUILD_ID));
    let mainMember = null;
    let authorized = false;
    let isDev = false;

    if (hasMainGuild) {
      mainMember = await getMainMember(clientObj, rootConfig.GUILD_ID, userId);
      if (mainMember) {
        authorized = await userHasAnyMainRole(clientObj, rootConfig.GUILD_ID, userId, allowedRoleIds);
        const devId = rootConfig.ROLES?.DEVELOPER ? String(rootConfig.ROLES.DEVELOPER) : null;
        isDev = Boolean(devId && (await userHasAnyMainRole(clientObj, rootConfig.GUILD_ID, userId, [devId])));
      }
    } else if (String(interaction.guild?.id || '') !== String(rootConfig.MANAGEMENT_GUILD_ID)) {
      // Tek sunuculu eski birim testleri için geriye dönük uyumlu yol
      authorized = this._isAuthorizedStaff(interaction.member);
      isDev = this._isDeveloper(interaction.member);
    }

    if (!authorized) {
      return interaction.reply({
        content: '❌ Bu işlem için ana sunucuda yetkili rolüne sahip olmalısın.',
        flags: MessageFlags.Ephemeral,
      });
    }

    const displayName =
      mainMember?.displayName ||
      interaction.member?.displayName ||
      interaction.user?.globalName ||
      interaction.user?.username ||
      'Yetkili';

    return this.state.withOrderLock(orderId, async () => {
      const rec = this.state.getOrderRecord(orderId);
      if (!rec) {
        return interaction.reply({
          content: '❌ Bu sipariş bulunamadı.',
          flags: MessageFlags.Ephemeral,
        });
      }

      if (prefix === 'shop_claim') {
        if (rec.completedAt) {
          return interaction.reply({
            content: 'ℹ️ Bu sipariş zaten tamamlandı.',
            flags: MessageFlags.Ephemeral,
          });
        }
        if (rec.claimedBy && rec.claimedBy !== userId) {
          return interaction.reply({
            content: '⚠️ Bu siparişle zaten başka bir yetkili ilgileniyor.',
            flags: MessageFlags.Ephemeral,
          });
        }
        if (rec.claimedBy === userId) {
          return interaction.reply({
            content: 'ℹ️ Bu sipariş zaten senin üzerine kayıtlı.',
            flags: MessageFlags.Ephemeral,
          });
        }

        const now = this.now();
        this.state.upsertOrderRecord(orderId, { claimedBy: userId, claimedAt: now });
        const embed = this._rebuildEmbedForButtonAction(interaction.message, {
          action: 'claim',
          memberName: displayName,
        });
        const components = buildOrderActionRow({
          orderId,
          claimedBy: userId,
          completedAt: null,
          config: this.config,
        });
        return interaction.update({
          embeds: [embed],
          components,
          allowedMentions: { roles: [], users: [], parse: [] },
        });
      }

      if (prefix === 'shop_unclaim') {
        if (rec.completedAt) {
          return interaction.reply({
            content: 'ℹ️ Tamamlanmış bir sipariş bırakılamaz.',
            flags: MessageFlags.Ephemeral,
          });
        }
        if (!rec.claimedBy) {
          return interaction.reply({
            content: 'ℹ️ Bu siparişle şu an ilgilenen kimse yok.',
            flags: MessageFlags.Ephemeral,
          });
        }
        if (rec.claimedBy !== userId && !isDev) {
          return interaction.reply({
            content: '❌ Siparişi yalnızca ilgilenen kişi bırakabilir.',
            flags: MessageFlags.Ephemeral,
          });
        }

        this.state.upsertOrderRecord(orderId, { claimedBy: null, claimedAt: null });
        const embed = this._rebuildEmbedForButtonAction(interaction.message, {
          action: 'unclaim',
          memberName: displayName,
        });
        const components = buildOrderActionRow({
          orderId,
          claimedBy: null,
          completedAt: null,
          config: this.config,
        });
        return interaction.update({
          embeds: [embed],
          components,
          allowedMentions: { roles: [], users: [], parse: [] },
        });
      }

      if (prefix === 'shop_done') {
        if (rec.completedAt) {
          return interaction.reply({
            content: 'ℹ️ Bu sipariş zaten tamamlandı.',
            flags: MessageFlags.Ephemeral,
          });
        }
        if (rec.claimedBy && rec.claimedBy !== userId && !isDev) {
          return interaction.reply({
            content: '❌ Bu siparişi yalnızca ilgilenen kişi veya Developer tamamlandı olarak işaretleyebilir.',
            flags: MessageFlags.Ephemeral,
          });
        }

        const now = this.now();
        this.state.upsertOrderRecord(orderId, {
          claimedBy: rec.claimedBy || userId,
          completedAt: now,
          completedBy: userId,
        });
        const embed = this._rebuildEmbedForButtonAction(interaction.message, {
          action: 'done',
          memberName: displayName,
          completedAt: now,
        });
        return interaction.update({
          embeds: [embed],
          components: [],
          allowedMentions: { roles: [], users: [], parse: [] },
        });
      }

      return null;
    });
  }
}

module.exports = {
  ShopierNotifier,
  isShopierCustomId,
  classifyDiscordError,
};
