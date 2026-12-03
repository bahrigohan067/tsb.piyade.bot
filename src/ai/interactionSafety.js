/**
 * Piyade AI Güvenli Discord Etkileşim Yardımcıları (src/ai/interactionSafety.js)
 *
 * - Tüm Piyade AI buton, modal, select ve /ai komut yanıtlarında 3 sn sınırı aşımı
 *   (10062 Unknown interaction), çift yanıt (40060 already acknowledged) ve
 *   silinmiş mesaj (10008 Unknown message) hatalarını yakalayıp sessizce yutar.
 * - Etkileşim hataları hiçbir zaman "Yakalanmamış Exception" oluşturmaz.
 * - Eski deprecated ephemeral bayrağı yerine her zaman `flags: MessageFlags.Ephemeral` kullanır.
 */

const { MessageFlags } = require('discord.js');

const IGNORABLE_DISCORD_CODES = new Set([10062, 40060, 10008]);

/**
 * Hatanın sessizce yutulabilecek Discord etkileşim/mesaj hatası (10062/40060/10008) olup olmadığını kontrol eder.
 * @param {any} err
 * @returns {{ ignorable: boolean, code: number|null }}
 */
function inspectIgnorableDiscordError(err) {
  if (!err) return { ignorable: false, code: null };
  const code = Number(err.code || err.rawError?.code || 0);
  if (IGNORABLE_DISCORD_CODES.has(code)) {
    return { ignorable: true, code };
  }
  const msg = String(err.message || '');
  if (/Unknown interaction/i.test(msg)) return { ignorable: true, code: 10062 };
  if (/already been acknowledged/i.test(msg)) return { ignorable: true, code: 40060 };
  if (/Unknown Message/i.test(msg)) return { ignorable: true, code: 10008 };
  return { ignorable: false, code: code || null };
}

/**
 * Payload içindeki eski ephemeral alanını flags: MessageFlags.Ephemeral'e çevirir
 * ve allowedMentions güvencesi ekler.
 */
function normalizePayload(payload, { stripFlags = false } = {}) {
  const base = payload && typeof payload === 'object' ? { ...payload } : { content: String(payload || '') };
  if (base.ephemeral === true) {
    delete base.ephemeral;
    if (!stripFlags) {
      base.flags = MessageFlags.Ephemeral;
    }
  } else if (base.ephemeral === false) {
    delete base.ephemeral;
  }
  if (stripFlags && Object.prototype.hasOwnProperty.call(base, 'flags')) {
    delete base.flags;
  }
  if (!base.allowedMentions) {
    base.allowedMentions = { parse: [] };
  }
  return base;
}

/**
 * Herhangi bir ağ/DB/fetch işinden ÖNCE etkileşimi ephemeral olarak beklemeye alır (deferReply).
 */
async function safeDeferReply(interaction, { metrics = null, flags = MessageFlags.Ephemeral } = {}) {
  if (!interaction) return { ok: false, skipped: true };
  if (interaction.replied || interaction.deferred) {
    return { ok: true, alreadyHandled: true };
  }
  if (typeof interaction.deferReply !== 'function') {
    return { ok: false, skipped: true };
  }
  try {
    await interaction.deferReply({ flags });
    return { ok: true, deferred: true };
  } catch (err) {
    const info = inspectIgnorableDiscordError(err);
    if (info.ignorable) {
      metrics?.recordInteractionError?.(info.code);
      return { ok: false, swallowed: true, code: info.code };
    }
    metrics?.recordInteractionError?.(info.code || 0);
    return { ok: false, swallowed: true, code: info.code };
  }
}

/**
 * Bileşen (buton/select) etkileşimini güncelleme için beklemeye alır (deferUpdate).
 */
async function safeDeferUpdate(interaction, { metrics = null } = {}) {
  if (!interaction) return { ok: false, skipped: true };
  if (interaction.replied || interaction.deferred) {
    return { ok: true, alreadyHandled: true };
  }
  if (typeof interaction.deferUpdate !== 'function') {
    return { ok: false, skipped: true };
  }
  try {
    await interaction.deferUpdate();
    return { ok: true, deferred: true };
  } catch (err) {
    const info = inspectIgnorableDiscordError(err);
    if (info.ignorable) {
      metrics?.recordInteractionError?.(info.code);
      return { ok: false, swallowed: true, code: info.code };
    }
    metrics?.recordInteractionError?.(info.code || 0);
    return { ok: false, swallowed: true, code: info.code };
  }
}

/**
 * Etkileşimin durumuna (deferred / replied / yeni) göre editReply, update, followUp veya reply ile
 * güvenli yanıt verir; 10062/40060/10008 hatalarını yakalayıp sessizce yutar.
 */
async function safeRespond(interaction, payload, { preferUpdate = false, metrics = null } = {}) {
  if (!interaction) return { ok: false, skipped: true };

  try {
    if (interaction.deferred) {
      if (typeof interaction.editReply === 'function') {
        const res = await interaction.editReply(normalizePayload(payload, { stripFlags: true }));
        return { ok: true, method: 'editReply', result: res };
      }
      if (typeof interaction.followUp === 'function') {
        const res = await interaction.followUp(normalizePayload(payload, { stripFlags: false }));
        return { ok: true, method: 'followUp', result: res };
      }
    }

    if (interaction.replied) {
      if (typeof interaction.followUp === 'function') {
        const res = await interaction.followUp(normalizePayload(payload, { stripFlags: false }));
        return { ok: true, method: 'followUp', result: res };
      }
      if (typeof interaction.editReply === 'function') {
        const res = await interaction.editReply(normalizePayload(payload, { stripFlags: true }));
        return { ok: true, method: 'editReply', result: res };
      }
    }

    if (preferUpdate && typeof interaction.update === 'function') {
      const res = await interaction.update(normalizePayload(payload, { stripFlags: true }));
      return { ok: true, method: 'update', result: res };
    }

    if (typeof interaction.reply === 'function') {
      const res = await interaction.reply(normalizePayload(payload, { stripFlags: false }));
      return { ok: true, method: 'reply', result: res };
    }

    return { ok: false, skipped: true };
  } catch (err) {
    const info = inspectIgnorableDiscordError(err);
    metrics?.recordInteractionError?.(info.code || 0);
    // 10062, 40060 ve 10008 (ve diğer etkileşim yanıt hataları) asla Yakalanmamış Exception oluşturmaz
    return { ok: false, swallowed: true, code: info.code, ignorable: info.ignorable };
  }
}

module.exports = {
  IGNORABLE_DISCORD_CODES,
  inspectIgnorableDiscordError,
  normalizePayload,
  safeDeferReply,
  safeDeferUpdate,
  safeRespond,
};
