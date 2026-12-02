/**
 * Piyade AI Salt Okunur Kullanıcı Rolü Okuyucu (src/ai/roleReader.js)
 *
 * - Yalnızca sohbet eden (thread sahibi) üyenin GÜNCEL Discord rollerini okur.
 * - Başka üyelerin rollerine ASLA erişmez.
 * - @everyone, yönetilen (managed) bot rolleri, kozmetik renk rolleri, AI.ROLE_HIDE_IDS
 *   ve (varsayılan) uyarı/askı/yasaklı disiplin rolleri LİSTELENMEZ.
 * - Rol verilerini yalnızca bellekte 60 sn önbellekler; kalıcı diske YAZMAZ.
 */

const config = require('../../config');
const knowledgeBase = require('./knowledgeBase');

const ROLE_CACHE_TTL_MS = 60 * 1000;

class RoleReader {
  constructor(options = {}) {
    this.now = options.nowFn || (() => Date.now());
    this.kb = options.knowledgeBase || knowledgeBase;
    this.cache = new Map(); // Map<userId, { fetchedAt: number, ok: boolean, roles: Array<{ name, description }> }>
  }

  /**
   * Gizlenecek rol ID kümesini config.js üzerinden hesaplar.
   */
  _getHiddenRoleIds(aiCfg = config.AI) {
    const hidden = new Set((aiCfg?.ROLE_HIDE_IDS || []).map(String));

    // Renk rolleri her zaman kozmetik olarak gizlenir
    for (const c of config.COLOR_ROLES || []) {
      if (c?.id) hidden.add(String(c.id));
    }

    // Disiplin / uyarı / askı / yasaklı rolleri varsayılan olarak GİZLENİR
    if (aiCfg?.ROLE_INCLUDE_DISCIPLINE !== true) {
      const r = config.ROLES || {};
      for (const id of r.WARNINGS || []) hidden.add(String(id));
      for (const id of r.STAFF_WARNINGS || []) hidden.add(String(id));
      if (r.SUSPENDED) hidden.add(String(r.SUSPENDED));
      if (r.BANNED) hidden.add(String(r.BANNED));
      for (const id of Object.values(r.WARNING_ROLES_MAP || {})) {
        if (id) hidden.add(String(id));
      }
    }

    return hidden;
  }

  /**
   * Sadece thread sahibi olan üyenin rollerini taze biçimde okur (60 sn bellek önbellekli).
   */
  async readOwnerRoles(guild, ownerId, { lang = 'tr', aiCfg = config.AI } = {}) {
    const uid = String(ownerId || '');
    if (!guild || !uid) {
      return { ok: false, roles: [], error: 'NO_GUILD_OR_USER' };
    }

    const now = this.now();
    const cached = this.cache.get(uid);
    if (cached && now - cached.fetchedAt < ROLE_CACHE_TTL_MS && cached.lang === lang) {
      return { ok: cached.ok, roles: cached.roles, fromCache: true };
    }

    let member = null;
    try {
      if (typeof guild.members?.fetch === 'function') {
        member = await guild.members.fetch(uid);
      } else {
        member = guild.members?.cache?.get?.(uid) || null;
      }
    } catch {
      // Hata durumunda dürüstçe bilgi alınamadığını döndür (eski veya sahte rol uydurma!)
      return { ok: false, roles: [], error: 'ROLE_FETCH_FAILED' };
    }

    if (!member || !member.roles?.cache) {
      return { ok: false, roles: [], error: 'MEMBER_NOT_FOUND' };
    }

    const hiddenIds = this._getHiddenRoleIds(aiCfg);
    const rolesCollection = member.roles.cache;
    const rawRoles =
      typeof rolesCollection.values === 'function'
        ? Array.from(rolesCollection.values())
        : Array.isArray(rolesCollection)
          ? rolesCollection
          : [];

    const visibleRoles = rawRoles
      .filter((role) => {
        if (!role || !role.id) return false;
        const rid = String(role.id);
        if (rid === String(guild.id)) return false; // @everyone hariç
        if (role.managed === true) return false;    // Yönetilen bot/booster rolleri hariç
        if (hiddenIds.has(rid)) return false;
        return true;
      })
      .sort((a, b) => (Number(b.position) || 0) - (Number(a.position) || 0))
      .map((role) => {
        const name = String(role.name || '').trim();
        const desc = this.kb.getRoleDescription(name, lang) || null;
        return { name, description: desc };
      })
      .filter((r) => Boolean(r.name));

    const entry = {
      fetchedAt: now,
      lang,
      ok: true,
      roles: visibleRoles,
    };
    this.cache.set(uid, entry);
    if (this.cache.size > 500) {
      this.cache.delete(this.cache.keys().next().value);
    }

    return { ok: true, roles: visibleRoles, fromCache: false };
  }

  /**
   * Model talimatına eklenecek <kullanıcı_rolleri> bloğunu üretir (rol ID'si İÇERMEZ).
   */
  formatRolesBlock(roleResult, displayName = '') {
    const safeName = String(displayName || '').replace(/[<>@\r\n]/g, '').trim().slice(0, 60);
    if (!roleResult || !roleResult.ok) {
      return (
        `<kullanıcı_rolleri>\n` +
        `Sohbet eden üye: ${safeName || 'Üye'}\n` +
        `Durum: Kullanıcının güncel Discord rolleri şu an teknik bir nedenle okunamadı. Kullanıcı rollerini sorarsa bunu dürüstçe söyle ve rol tahmin etme.\n` +
        `</kullanıcı_rolleri>`
      );
    }

    if (roleResult.roles.length === 0) {
      return (
        `<kullanıcı_rolleri>\n` +
        `Sohbet eden üye: ${safeName || 'Üye'}\n` +
        `Roller: Listelenebilir özel topluluk rolü görünmüyor.\n` +
        `Not: Yalnızca bu kullanıcının kendi rollerinden bahset; başka üyelerin rollerini asla paylaşma.\n` +
        `</kullanıcı_rolleri>`
      );
    }

    const lines = roleResult.roles.map((r) =>
      r.description ? `- ${r.name}: ${r.description}` : `- ${r.name}`
    );

    return (
      `<kullanıcı_rolleri>\n` +
      `Sohbet eden üye: ${safeName || 'Üye'}\n` +
      `Sahip olduğu güncel roller (gizli/kozmetik/disiplin rolleri hariç):\n` +
      `${lines.join('\n')}\n` +
      `Not: Yalnızca bu kullanıcının kendi rollerini yorumla; başka üyelerin rollerini sorarsa kibarca reddet.\n` +
      `</kullanıcı_rolleri>`
    );
  }

  clearCache(userId = null) {
    if (userId) this.cache.delete(String(userId));
    else this.cache.clear();
  }
}

const roleReader = new RoleReader();
module.exports = roleReader;
module.exports.RoleReader = RoleReader;
