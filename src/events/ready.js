const { Events, ActivityType } = require('discord.js');
const config = require('../../config');
const { validateGamesConfig } = require('../../games.config');
const { ensureColorPanelMessage } = require('../utils/colorManager');
const { ensureRegisterPanelMessage } = require('../utils/panel');
const { ensureEnglishRole, logLanguageStartupStats } = require('../utils/i18n');
const { checkFeedbackChannelOnStartup } = require('../utils/feedbackManager');
const { checkRegistrationEditLogChannelOnStartup } = require('../commands/kayitDuzenle');
const activityTracker = require('../utils/activityTracker');
const privateRoomManager = require('../utils/privateRoomManager');
const voiceStayManager = require('../utils/voiceStayManager');
const aiManager = require('../ai/aiManager');
const siteApplicationService = require('../services/siteApplicationService');
const { economyService } = require('../economy');
const { marketService } = require('../economy/market');
const { gamesService } = require('../economy/games');
const { shopierService } = require('../integrations/shopier');
const { youtubeService } = require('../integrations/youtube');
const {
  ensureWarningPanelMessage,
  checkThirtyDayAmnesty,
  checkSuspendedExpirations,
} = require('../utils/warningManager');

/**
 * Slash komutlarını kaydeder. Discord 'kayıt-düzenle' (Türkçe Unicode harfler) adını reddederse
 * otomatik olarak 'kayit-duzenle' (seçenek: 'kisi') adına düşer ve uyarı loglar.
 */
async function deploySlashCommandsWithFallback(commandsManager, commandsData, client) {
  try {
    await commandsManager.set(commandsData);
    return { usedAsciiFallback: false };
  } catch (err) {
    const hasUnicodeEditCmd = commandsData.some((c) => c && c.name === 'kayıt-düzenle');
    if (!hasUnicodeEditCmd) {
      throw err;
    }

    const errMsg = String(err?.message || err || '');
    const isNameValidationErr =
      err?.code === 50035 ||
      /kayıt-düzenle|kişi|APPLICATION_COMMAND_INVALID_NAME|Invalid Form Body/i.test(errMsg);
    if (!isNameValidationErr) {
      throw err;
    }

    console.warn(
      `[SLASH KOMUTLAR UYARI] Discord 'kayıt-düzenle' adını reddettiği için 'kayit-duzenle' adına düşülüyor: ${errMsg}`
    );

    const fallbackData = commandsData.map((cmd) => {
      if (!cmd || cmd.name !== 'kayıt-düzenle') return cmd;
      return {
        ...cmd,
        name: 'kayit-duzenle',
        options: Array.isArray(cmd.options)
          ? cmd.options.map((opt) => (opt && opt.name === 'kişi' ? { ...opt, name: 'kisi' } : opt))
          : cmd.options,
      };
    });

    if (client?.commands && client.commands.has('kayıt-düzenle')) {
      client.commands.set('kayit-duzenle', client.commands.get('kayıt-düzenle'));
    }

    await commandsManager.set(fallbackData);
    return { usedAsciiFallback: true };
  }
}

module.exports = {
  deploySlashCommandsWithFallback,
  name: Events.ClientReady,
  once: true,
  async execute(client) {
    console.log(`=========================================`);
    console.log(`🤖 Bot Aktif: ${client.user.tag}`);
    console.log(`🆔 Bot ID: ${client.user.id}`);
    console.log(`🌐 Sunucu Sayısı: ${client.guilds.cache.size}`);
    console.log(`=========================================`);

    // Oyun yapılandırması doğrulaması (4+ oyun uyarısı ve alan limitleri)
    validateGamesConfig();

    // Bot durumu ayarlama
    client.user.setPresence({
      activities: [
        {
          name: config.BRAND_NAME,
          type: ActivityType.Watching,
        },
      ],
      status: 'online',
    });

    // Slash Komutlarını Sunucuya Kaydetme (Anında aktif olur)
    try {
      const commandsData = [];
      for (const command of client.commands.values()) {
        commandsData.push(command.data.toJSON());
      }

      if (config.GUILD_ID) {
        const guild = client.guilds.cache.get(config.GUILD_ID);
        if (guild) {
          await deploySlashCommandsWithFallback(guild.commands, commandsData, client);
          console.log(`[SLASH KOMUTLAR] ${commandsData.length} komut '${guild.name}' sunucusuna başarıyla yüklendi.`);

          // Sunucu açılışında Kayıt Paneli, Renk Paneli, Uyarı Paneli, Dil Raporu, Log Kontrolleri ve Oyun Etkinliği sistemini başlat
          setTimeout(async () => {
            await ensureEnglishRole(guild).catch(() => {});
            logLanguageStartupStats(guild);
            ensureRegisterPanelMessage(guild).catch(() => {});
            ensureColorPanelMessage(guild).catch(() => {});
            ensureWarningPanelMessage(guild).catch(() => {});
            checkFeedbackChannelOnStartup(guild).catch(() => {});
            checkRegistrationEditLogChannelOnStartup(guild).catch(() => {});
            activityTracker.setPresenceEnabled(!client.activityPresenceDisabled);
            activityTracker.initForGuild(guild, client).catch((err) => {
              console.error('[OYUN ETKİNLİĞİ BAŞLATMA HATASI]:', err.message);
            });
            privateRoomManager.initForGuild(guild, client).catch((err) => {
              console.error('[ÖZEL ODA BAŞLATMA HATASI]:', err.message);
            });
            voiceStayManager.initForGuild(guild, client).catch((err) => {
              console.error('[SABİT SES BAŞLATMA HATASI]:', err.message);
            });
            aiManager.initForGuild(guild, client).catch((err) => {
              console.error('[PİYADE AI BAŞLATMA HATASI]:', err.message);
            });
            siteApplicationService.initForGuild(guild, client).catch((err) => {
              console.error('[SİTE BAŞVURU BAŞLATMA HATASI]:', err.message);
            });
            economyService
              .initForGuild(guild, client)
              .then(() => marketService.initForGuild(guild, client))
              .then(() => gamesService.initForGuild(guild, client))
              .catch((err) => {
                console.error('[EKONOMİ / BORSA / OYUNLAR BAŞLATMA HATASI]:', err.message);
              });
            shopierService.initForGuild(guild, client).catch((err) => {
              console.error('[SHOPIER BAŞLATMA HATASI]:', err.message);
            });
            youtubeService.initForGuild(guild).catch((err) => {
              console.error('[YOUTUBE BAŞLATMA HATASI]:', err.message);
            });
          }, 5000);
        } else {
          console.warn(`[SLASH KOMUTLAR] Guild ID (${config.GUILD_ID}) önbellekte bulunamadı. Genel (Global) olarak kaydediliyor...`);
          await deploySlashCommandsWithFallback(client.application.commands, commandsData, client);
          checkFeedbackChannelOnStartup(null).catch(() => {});
          checkRegistrationEditLogChannelOnStartup(null).catch(() => {});
          privateRoomManager.validateConfigWithGuild(null);
        }
      } else {
        await deploySlashCommandsWithFallback(client.application.commands, commandsData, client);
        console.log(`[SLASH KOMUTLAR] ${commandsData.length} komut genel olarak kaydedildi.`);
        checkFeedbackChannelOnStartup(null).catch(() => {});
        checkRegistrationEditLogChannelOnStartup(null).catch(() => {});
        privateRoomManager.validateConfigWithGuild(null);
      }
    } catch (err) {
      console.error('[SLASH KOMUTLAR] Komutlar yüklenirken hata oluştu:', err);
    }

    // Uyarı Sistemi: 30 Dakikada Bir @Askıda (1 Haftalık Karantina) Süre Kontrolü
    setTimeout(() => {
      checkSuspendedExpirations(client).catch(() => {});
      checkThirtyDayAmnesty(client).catch(() => {});
    }, 15000);

    setInterval(() => {
      checkSuspendedExpirations(client).catch(() => {});
    }, 30 * 60 * 1000); // Her 30 dakikada bir

    // Uyarı Sistemi: Saat Başı 30 Günlük Otomatik Af Kontrolü
    setInterval(() => {
      checkThirtyDayAmnesty(client).catch(() => {});
    }, 60 * 60 * 1000); // Her 1 saatte bir
  },
};
