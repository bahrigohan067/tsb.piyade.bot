/**
 * Shopier Para Emojisi Çözümleyici (src/integrations/shopier/emoji.js)
 *
 * Açılışta ve her saat sunucu emojilerinden EMOJI_NAME (808643flyingmoney) arar;
 * bulunursa <:ad:id> (animasyonluysa <a:ad:id>), bulunamazsa EMOJI_FALLBACK (💸) döndürür.
 */

const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');

class ShopierEmojiResolver {
  constructor({ config = defaultShopierConfig, nowFn = () => Date.now() } = {}) {
    this.config = config;
    this.now = nowFn;
    this.status = {
      name: String(config.EMOJI_NAME || '808643flyingmoney'),
      fallback: String(config.EMOJI_FALLBACK || '💸'),
      found: false,
      id: null,
      animated: false,
      formatted: String(config.EMOJI_FALLBACK || '💸'),
      checkedAt: null,
    };
  }

  /**
   * Sunucu emojileri içinden para emojisini çözer ve sonucu önbelleğe alır.
   */
  async resolve(guildOrGuilds) {
    const targetName = String(this.config.EMOJI_NAME || '808643flyingmoney').trim().toLowerCase();
    const fallback = String(this.config.EMOJI_FALLBACK || '💸');
    const checkedAt = this.now();
    const guilds = (Array.isArray(guildOrGuilds) ? guildOrGuilds : [guildOrGuilds]).filter(Boolean);

    let foundEmoji = null;
    for (const guild of guilds) {
      if (foundEmoji) break;
      try {
      const cache = guild?.emojis?.cache;
      if (cache && typeof cache.find === 'function') {
        foundEmoji = cache.find((e) => String(e?.name || '').toLowerCase() === targetName) || null;
      } else if (cache && typeof cache.values === 'function') {
        for (const e of cache.values()) {
          if (String(e?.name || '').toLowerCase() === targetName) {
            foundEmoji = e;
            break;
          }
        }
      }

      if (!foundEmoji && typeof guild?.emojis?.fetch === 'function') {
        const fetched = await guild.emojis.fetch().catch(() => null);
        if (fetched && typeof fetched.find === 'function') {
          foundEmoji = fetched.find((e) => String(e?.name || '').toLowerCase() === targetName) || null;
        }
      }
    } catch {
      foundEmoji = null;
    }
    }

    if (foundEmoji && foundEmoji.id && foundEmoji.name) {
      const animated = Boolean(foundEmoji.animated);
      const formatted = animated
        ? `<a:${foundEmoji.name}:${foundEmoji.id}>`
        : `<:${foundEmoji.name}:${foundEmoji.id}>`;
      this.status = {
        name: this.config.EMOJI_NAME,
        fallback,
        found: true,
        id: String(foundEmoji.id),
        animated,
        formatted,
        checkedAt,
      };
      return this.status;
    }

    this.status = {
      name: this.config.EMOJI_NAME,
      fallback,
      found: false,
      id: null,
      animated: false,
      formatted: fallback,
      checkedAt,
    };
    return this.status;
  }

  getEmoji() {
    return this.status.formatted || this.config.EMOJI_FALLBACK || '💸';
  }

  getStatus() {
    return { ...this.status };
  }
}

module.exports = {
  ShopierEmojiResolver,
};
