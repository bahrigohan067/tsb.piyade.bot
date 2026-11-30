/**
 * Sabit Ses Kanalı (7/24 Ses Odasında Kalma) Yöneticisi
 *
 * - Botu yapılandırılan ses kanalında (config.VOICE_STAY.CHANNEL_ID) sessiz ve sağır
 *   (selfMute: true, selfDeaf: true) şekilde sürekli bağlı tutar.
 * - Bot kanaldan atılır, başka kanala taşınır veya bağlantı koparsa otomatik olarak
 *   aynı ses kanalına geri döner.
 * - Diğer sistemlere (oyun etkinliği, özel oda, kayıt, uyarı vb.) hiçbir şekilde dokunmaz;
 *   voiceStateUpdate içinde yalnızca botun kendi kullanıcı kimliğini izler.
 */

const { ChannelType, PermissionFlagsBits } = require('discord.js');
const discordVoice = require('@discordjs/voice');
const config = require('../../config');

const DEFAULT_DISCONNECT_GRACE_MS = 5000; // Geçici ağ kesintisi / Discord ses sunucusu geçişi bekleme süresi
const DEFAULT_READY_TIMEOUT_MS = 30000;   // Ready durumuna geçme zaman aşımı (ms)

class VoiceStayManager {
  constructor(options = {}) {
    this.customConfig = options.config || null;
    this.voiceApi = options.voiceApi || discordVoice;
    this._setTimeout = options.setTimeoutFn || setTimeout;
    this._clearTimeout = options.clearTimeoutFn || clearTimeout;
    this._setInterval = options.setIntervalFn || setInterval;
    this._clearInterval = options.clearIntervalFn || clearInterval;
    this.logger = options.logger || console;

    this.guild = null;
    this.client = null;
    this.connection = null;
    this.shuttingDown = false;
    this.connecting = false;
    this.consecutiveFailures = 0;
    this.lastWarnKey = null;

    this._internalDestroying = new WeakSet();
    this._reconnectTimer = null;
    this._watchdogTimer = null;
    this._disconnectGraceTimer = null;
    this._readyWaitTimer = null;
  }

  getConfig() {
    return this.customConfig || config.VOICE_STAY || {};
  }

  /**
   * Belirtilen sunucu için sabit ses kanalı bağlantısını ve 60 sn güvenlik ağı taramasını başlatır.
   */
  async initForGuild(guild, client = null) {
    this.guild = guild || null;
    this.client = client || guild?.client || null;
    this.shuttingDown = false;
    this.consecutiveFailures = 0;
    this.lastWarnKey = null;

    const cfg = this.getConfig();
    if (cfg.ENABLED === false) {
      return { ok: false, reason: 'DISABLED' };
    }
    if (!guild || !cfg.CHANNEL_ID) {
      this._warnOnce('MISSING_CONFIG', '[SABİT SES UYARI] Sunucu veya VOICE_STAY.CHANNEL_ID tanımlı değil; sabit ses pasif.');
      return { ok: false, reason: 'MISSING_CONFIG' };
    }

    const result = await this.ensureConnected('startup');
    this._startWatchdog();
    return result;
  }

  /**
   * Botu hedef ses kanalına bağlar (zaten sağlıklı bağlıysa dokunmaz).
   */
  async ensureConnected(reason = 'ensure') {
    if (this.shuttingDown || !this.guild) {
      return { ok: false, reason: 'NOT_ACTIVE' };
    }

    const cfg = this.getConfig();
    if (cfg.ENABLED === false || !cfg.CHANNEL_ID) {
      return { ok: false, reason: 'DISABLED' };
    }

    if (this.connecting) {
      return { ok: false, reason: 'CONNECTING' };
    }

    this.connecting = true;
    this._clearReconnectTimer();

    try {
      const targetChannelId = String(cfg.CHANNEL_ID);
      const guild = this.guild;

      // 1. Hedef ses kanalını doğrula
      let channel = guild.channels?.cache?.get?.(targetChannelId) || null;
      if (!channel && typeof guild.channels?.fetch === 'function') {
        channel = await guild.channels.fetch(targetChannelId).catch(() => null);
      }

      if (!channel) {
        this._warnOnce(
          `CHANNEL_NOT_FOUND:${targetChannelId}`,
          `[SABİT SES UYARI] Hedef ses kanalı bulunamadı (${targetChannelId}). Kanal ID veya erişim iznini kontrol edin.`
        );
        this._scheduleReconnect('channel-not-found');
        return { ok: false, reason: 'CHANNEL_NOT_FOUND' };
      }

      const isVoiceChannel =
        channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice;
      if (!isVoiceChannel) {
        this._warnOnce(
          `NOT_VOICE:${targetChannelId}`,
          `[SABİT SES UYARI] Hedef kanal (${targetChannelId}) bir ses kanalı değil.`
        );
        return { ok: false, reason: 'NOT_VOICE_CHANNEL' };
      }

      // 2. Botun kanal izinlerini (Görüntüle + Bağlan) doğrula
      const botMember = guild.members?.me || null;
      if (botMember && typeof channel.permissionsFor === 'function') {
        const perms = channel.permissionsFor(botMember);
        if (perms && typeof perms.has === 'function') {
          const canView = perms.has(PermissionFlagsBits.ViewChannel);
          const canConnect = perms.has(PermissionFlagsBits.Connect);
          if (!canView || !canConnect) {
            this._warnOnce(
              `NO_PERM:${targetChannelId}`,
              `[SABİT SES UYARI] Botun '${channel.name}' (${targetChannelId}) kanalında Görüntüle/Bağlan izni yok.`
            );
            this._scheduleReconnect('missing-permissions');
            return { ok: false, reason: 'MISSING_PERMISSIONS' };
          }
        }
      }

      // 3. Zaten aynı kanala sağlıklı bir bağlantı varsa tekrar bağlanma
      const { VoiceConnectionStatus } = this.voiceApi;
      const existing =
        this.connection ||
        (typeof this.voiceApi.getVoiceConnection === 'function'
          ? this.voiceApi.getVoiceConnection(guild.id)
          : null);

      const existingStatus = existing?.state?.status;
      const existingChannelId = existing?.joinConfig?.channelId
        ? String(existing.joinConfig.channelId)
        : null;
      const cachedBotVoiceChannelId = botMember?.voice?.channelId
        ? String(botMember.voice.channelId)
        : null;

      const isHealthyStatus =
        existingStatus === VoiceConnectionStatus.Ready ||
        existingStatus === VoiceConnectionStatus.Connecting ||
        existingStatus === VoiceConnectionStatus.Signalling;

      const botIsElsewhere =
        Boolean(cachedBotVoiceChannelId) && cachedBotVoiceChannelId !== targetChannelId;

      if (existing && existingChannelId === targetChannelId && isHealthyStatus && !botIsElsewhere) {
        this.connection = existing;
        return { ok: true, alreadyConnected: true, channelId: targetChannelId };
      }

      // Eski veya farklı kanaldaki bağlantıyı güvenle temizle
      if (existing) {
        this._destroyConnectionSilently(existing);
      }

      // 4. Yeni ses bağlantısını oluştur (sessiz ve sağır olarak sadece kanalda durur)
      const conn = this.voiceApi.joinVoiceChannel({
        channelId: targetChannelId,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: cfg.SELF_DEAF !== false,
        selfMute: cfg.SELF_MUTE !== false,
      });

      this.connection = conn;
      this.lastWarnKey = null;
      this._attachConnectionListeners(conn, channel, reason);
      return { ok: true, alreadyConnected: false, channelId: targetChannelId };
    } catch (err) {
      this.logger.warn(`[SABİT SES HATASI] (${reason}): ${err?.message || err}`);
      this._scheduleReconnect('join-error');
      return { ok: false, reason: 'JOIN_ERROR', error: err?.message || String(err) };
    } finally {
      this.connecting = false;
    }
  }

  /**
   * Ses bağlantısının yaşam döngüsü olaylarını (Ready, Disconnected, Destroyed, error) izler.
   */
  _attachConnectionListeners(conn, channel, reason) {
    const { VoiceConnectionStatus } = this.voiceApi;

    this._clearReadyWaitTimer();
    this._clearDisconnectGraceTimer();

    // Belirli sürede Ready olmazsa bağlantıyı yenile
    this._readyWaitTimer = this._setTimeout(() => {
      this._readyWaitTimer = null;
      if (this.shuttingDown || this.connection !== conn) return;
      if (conn.state?.status !== VoiceConnectionStatus.Ready) {
        this.logger.warn(
          `[SABİT SES UYARI] Bağlantı ${DEFAULT_READY_TIMEOUT_MS / 1000} sn içinde hazır olamadı (${conn.state?.status || 'bilinmiyor'}), yeniden deneniyor.`
        );
        this._destroyConnectionSilently(conn);
        this._scheduleReconnect('ready-timeout');
      }
    }, DEFAULT_READY_TIMEOUT_MS);
    this._readyWaitTimer?.unref?.();

    conn.on('error', (err) => {
      this.logger.warn(`[SABİT SES BAĞLANTI HATASI]: ${err?.message || err}`);
    });

    conn.on(VoiceConnectionStatus.Ready, () => {
      if (this.connection !== conn) return;
      this._clearReadyWaitTimer();
      this._clearDisconnectGraceTimer();
      this._clearReconnectTimer();
      this.consecutiveFailures = 0;
      this.lastWarnKey = null;
      this.logger.log(
        `[SABİT SES] Bot '${channel.name}' (${channel.id}) ses kanalında aktif (${reason}).`
      );
    });

    conn.on(VoiceConnectionStatus.Signalling, () => {
      if (this.connection !== conn) return;
      this._clearDisconnectGraceTimer();
    });

    conn.on(VoiceConnectionStatus.Connecting, () => {
      if (this.connection !== conn) return;
      this._clearDisconnectGraceTimer();
    });

    conn.on(VoiceConnectionStatus.Disconnected, () => {
      if (this.shuttingDown || this._internalDestroying.has(conn) || this.connection !== conn) {
        return;
      }

      // Discord'un geçici sunucu geçişi / otomatik toparlanması için kısa bekleme süresi tanı
      this._clearDisconnectGraceTimer();
      this._disconnectGraceTimer = this._setTimeout(() => {
        this._disconnectGraceTimer = null;
        if (this.shuttingDown || this._internalDestroying.has(conn) || this.connection !== conn) {
          return;
        }
        const status = conn.state?.status;
        if (
          status !== VoiceConnectionStatus.Ready &&
          status !== VoiceConnectionStatus.Connecting &&
          status !== VoiceConnectionStatus.Signalling
        ) {
          this._destroyConnectionSilently(conn);
          this._scheduleReconnect('disconnected');
        }
      }, DEFAULT_DISCONNECT_GRACE_MS);
      this._disconnectGraceTimer?.unref?.();
    });

    conn.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.connection === conn) {
        this.connection = null;
      }
      this._clearReadyWaitTimer();
      this._clearDisconnectGraceTimer();
      if (!this.shuttingDown && !this._internalDestroying.has(conn)) {
        this._scheduleReconnect('destroyed');
      }
    });
  }

  /**
   * Merkezi voiceStateUpdate dağıtıcısından beslenir.
   * Yalnızca botun kendi ses durumu hedef kanaldan çıktığında/taşındığında devreye girer.
   */
  handleVoiceStateUpdate(oldState, newState) {
    if (this.shuttingDown || !this.guild) return;

    const cfg = this.getConfig();
    if (cfg.ENABLED === false || !cfg.CHANNEL_ID) return;

    const botId =
      this.client?.user?.id ||
      this.guild?.members?.me?.id ||
      newState?.client?.user?.id ||
      oldState?.client?.user?.id ||
      null;
    if (!botId) return;

    const stateUserId = String(newState?.id || oldState?.id || '');
    if (stateUserId !== String(botId)) return;

    const stateGuildId = String(newState?.guild?.id || oldState?.guild?.id || '');
    if (stateGuildId && stateGuildId !== String(this.guild.id)) return;

    const targetChannelId = String(cfg.CHANNEL_ID);
    const nextChannelId = newState?.channelId ? String(newState.channelId) : null;

    if (nextChannelId === targetChannelId) {
      return;
    }

    // Bot kanaldan atıldı veya başka kanala taşındı -> hedef kanala geri dönmeyi planla
    this._scheduleReconnect(nextChannelId ? 'moved-away' : 'kicked-or-left');
  }

  /**
   * 60 sn'de bir botun hâlâ hedef ses kanalında sağlıklı bağlı olduğunu doğrulayan güvenlik ağı.
   */
  _startWatchdog() {
    this._clearWatchdog();
    const cfg = this.getConfig();
    const intervalMs = Math.max(5000, Number(cfg.WATCHDOG_INTERVAL_MS ?? 60000));
    this._watchdogTimer = this._setInterval(() => {
      this._runWatchdog().catch(() => {});
    }, intervalMs);
    this._watchdogTimer?.unref?.();
  }

  async _runWatchdog() {
    if (this.shuttingDown || !this.guild) return;
    const cfg = this.getConfig();
    if (cfg.ENABLED === false || !cfg.CHANNEL_ID) return;

    const { VoiceConnectionStatus } = this.voiceApi;
    const targetChannelId = String(cfg.CHANNEL_ID);
    const status = this.connection?.state?.status;
    const cachedCh = this.guild.members?.me?.voice?.channelId
      ? String(this.guild.members.me.voice.channelId)
      : null;

    const isHealthy =
      Boolean(this.connection) &&
      String(this.connection.joinConfig?.channelId || '') === targetChannelId &&
      (status === VoiceConnectionStatus.Ready ||
        status === VoiceConnectionStatus.Connecting ||
        status === VoiceConnectionStatus.Signalling) &&
      (!cachedCh || cachedCh === targetChannelId);

    if (!isHealthy) {
      await this.ensureConnected('watchdog');
    }
  }

  _scheduleReconnect(reason = 'retry') {
    if (this.shuttingDown) return;
    if (this._reconnectTimer) return;

    const cfg = this.getConfig();
    const baseDelay = Math.max(1000, Number(cfg.RECONNECT_DELAY_MS ?? 5000));
    const maxDelay = Math.max(baseDelay, Number(cfg.MAX_RECONNECT_DELAY_MS ?? 60000));
    const delay = Math.min(maxDelay, baseDelay * Math.pow(2, Math.min(this.consecutiveFailures, 4)));
    this.consecutiveFailures += 1;

    this._reconnectTimer = this._setTimeout(() => {
      this._reconnectTimer = null;
      this.ensureConnected(reason).catch(() => {});
    }, delay);
    this._reconnectTimer?.unref?.();
  }

  _destroyConnectionSilently(conn) {
    if (!conn) return;
    this._internalDestroying.add(conn);
    try {
      if (conn.state?.status !== this.voiceApi.VoiceConnectionStatus.Destroyed) {
        conn.destroy();
      }
    } catch {
      // Zaten yok edilmişse sessizce geç
    }
    if (this.connection === conn) {
      this.connection = null;
    }
  }

  _warnOnce(key, message) {
    if (this.lastWarnKey === key) return;
    this.lastWarnKey = key;
    this.logger.warn(message);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      this._clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _clearWatchdog() {
    if (this._watchdogTimer) {
      this._clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  _clearDisconnectGraceTimer() {
    if (this._disconnectGraceTimer) {
      this._clearTimeout(this._disconnectGraceTimer);
      this._disconnectGraceTimer = null;
    }
  }

  _clearReadyWaitTimer() {
    if (this._readyWaitTimer) {
      this._clearTimeout(this._readyWaitTimer);
      this._readyWaitTimer = null;
    }
  }

  /**
   * Zarif kapanışta (SIGTERM / SIGINT) tüm zamanlayıcıları durdurur ve ses bağlantısını temizce kapatır.
   */
  shutdown() {
    this.shuttingDown = true;
    this._clearReconnectTimer();
    this._clearWatchdog();
    this._clearDisconnectGraceTimer();
    this._clearReadyWaitTimer();
    if (this.connection) {
      this._destroyConnectionSilently(this.connection);
    }
  }
}

const voiceStayManager = new VoiceStayManager();
module.exports = voiceStayManager;
module.exports.VoiceStayManager = VoiceStayManager;
