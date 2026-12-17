const { Events, PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const config = require('../../config');
const globalChat = require('../../globalchat');
const database = require('../utils/database');
const aiManager = require('../ai/aiManager');
const { moderateMessage } = require('../utils/moderationManager');
const { handleMediaChannel } = require('../utils/mediaChannelManager');
const {
  enforceLockedChannelMessage,
  handleLockCommand,
  handleUnlockCommand,
} = require('../utils/lockManager');

module.exports = {
  name: Events.MessageCreate,
  async execute(message) {
    // Botların mesajlarını ve DM'leri yoksay
    if (message.author.bot || !message.guild) return;

    // Ana ve Yönetim sunucusu dışındaki sunucularda (Global Chat partnerleri) yalnızca Global Chat çalıştır
    const guildIdStr = String(message.guild.id || '');
    if (
      config.GUILD_ID &&
      guildIdStr &&
      guildIdStr !== String(config.GUILD_ID) &&
      guildIdStr !== String(config.MANAGEMENT_GUILD_ID || '')
    ) {
      globalChat.handleMessage(message, message.client);
      return;
    }

    // 0a. Kayıtlı Piyade AI özel sohbet alt başlıkları (kilit, medya, !temizle ve küfür filtresini bozmaz)
    if (database.isAiThread(message.channelId)) {
      if (config.AI?.EXEMPT_FROM_PROFANITY_FILTER === false) {
        moderateMessage(message).catch((err) =>
          console.error('[KÜFÜR FİLTRESİ HATASI]:', err.message)
        );
      }
      await aiManager.handleMessageCreate(message).catch((err) => {
        console.error('[PİYADE AI MESAJ HATASI]:', err.message);
      });
      return;
    }

    // 0. Kilitli Kanal Denetimi (Kanal kilitliyse ve 3 yetkili rolden biri yoksa mesajı anında sil)
    try {
      const isLockedBlocked = await enforceLockedChannelMessage(message);
      if (isLockedBlocked) return;
    } catch (err) {
      console.error('[KİLİTLİ KANAL DENETİM HATASI]:', err.message);
    }

    const content = message.content.trim();
    const lowerContent = content.toLowerCase();

    // !lock ve !unlock komutları
    if (lowerContent === '!lock' || lowerContent.startsWith('!lock ')) {
      await handleLockCommand(message);
      return;
    }

    if (lowerContent === '!unlock' || lowerContent.startsWith('!unlock ')) {
      await handleUnlockCommand(message);
      return;
    }

    // 1. Sadece Medya Kanalı Denetimi (Hedef kanalda düz metinleri siler ve uyarır)
    try {
      const isMediaRestricted = await handleMediaChannel(message);
      if (isMediaRestricted) return; // Düz yazı silindi ve uyarıldı, sonraki işlemleri durdur
    } catch (err) {
      console.error('[MEDYA KANALI DENETİM HATASI]:', err.message);
    }

    // Global Chat mesaj aktarımı (mevcut mesaj akışını engellemeden ayrı çalışır)
    globalChat.handleMessage(message, message.client);

    // Küfür / Argo kontrolü (mesaj silinmez; DM uyarısı + yetkili logu)
    moderateMessage(message).catch((err) =>
      console.error('[KÜFÜR FİLTRESİ HATASI]:', err.message)
    );

    // !temizle komutu kontrolü
    if (lowerContent.startsWith('!temizle')) {
      // Yetki Kontrolü (Mesajları Yönet, Yönetici veya Yetkili Rolleri)
      const hasPermission =
        message.member.permissions.has(PermissionFlagsBits.ManageMessages) ||
        message.member.permissions.has(PermissionFlagsBits.Administrator) ||
        message.member.roles.cache.has(config.ROLES.STAFF);

      if (!hasPermission) {
        const errorMsg = await message.reply({
          content: '❌ Bu komutu kullanmak için **Mesajları Yönet** yetkisine sahip olmalısınız!',
        }).catch(() => null);

        // 5 saniye sonra uyarıyı ve komutu temizle
        setTimeout(() => {
          message.delete().catch(() => {});
          if (errorMsg) errorMsg.delete().catch(() => {});
        }, 5000);
        return;
      }

      const args = content.split(/\s+/);
      const rawCount = args[1];

      // Sayı belirtilmemişse
      if (!rawCount) {
        const warnMsg = await message.reply({
          content: '⚠️ Lütfen silinecek mesaj miktarını belirtiniz!\nÖrnek kullanım: `!temizle 20` veya `!temizle 100`',
        }).catch(() => null);

        setTimeout(() => {
          message.delete().catch(() => {});
          if (warnMsg) warnMsg.delete().catch(() => {});
        }, 5000);
        return;
      }

      const count = parseInt(rawCount, 10);

      // Geçersiz sayı veya sıfır/negatif kontrolü
      if (isNaN(count) || count <= 0) {
        const warnMsg = await message.reply({
          content: '⚠️ Lütfen 1 veya daha büyük geçerli bir sayı giriniz!\nÖrnek: `!temizle 50`',
        }).catch(() => null);

        setTimeout(() => {
          message.delete().catch(() => {});
          if (warnMsg) warnMsg.delete().catch(() => {});
        }, 5000);
        return;
      }

      // En fazla tek seferde 300 mesaja kadar izin verelim (Discord rate limit koruması)
      const targetCount = Math.min(count, 300);

      try {
        // Komut yazılan mesajı hemen sil
        await message.delete().catch(() => {});

        let totalDeleted = 0;
        let remaining = targetCount;

        // Discord bulkDelete tek seferde max 100 mesaj silebilir, bu yüzden döngüyle silelim
        while (remaining > 0) {
          const batchSize = Math.min(remaining, 100);
          const deletedCollection = await message.channel.bulkDelete(batchSize, true);
          totalDeleted += deletedCollection.size;

          // Eğer silinen mesaj sayısı istenenden azsa (örneğin kanalda mesaj bitti veya 14 günden eski) dur
          if (deletedCollection.size < batchSize) {
            break;
          }

          remaining -= batchSize;
        }

        let infoText = `🗑️ Başarıyla **${totalDeleted}** adet mesaj temizlendi!`;
        if (totalDeleted < count) {
          infoText += `\n-# ⚠️ Discord kuralları gereği 14 günden eski mesajlar toplu olarak silinemez.`;
        }

        const successMsg = await message.channel.send({
          content: infoText,
        }).catch(() => null);

        // Bilgilendirme mesajını 4 saniye sonra otomatik sil
        if (successMsg) {
          setTimeout(() => {
            successMsg.delete().catch(() => {});
          }, 4000);
        }
      } catch (err) {
        console.error('[TEMİZLE KOMUTU HATASI]:', err);
        const errReply = await message.channel.send({
          content: `❌ Mesajlar silinirken bir hata oluştu: ${err.message}`,
        }).catch(() => null);

        if (errReply) {
          setTimeout(() => {
            errReply.delete().catch(() => {});
          }, 5000);
        }
      }
    }
  },
};
