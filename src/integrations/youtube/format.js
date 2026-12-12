/**
 * YouTube Duyuru Mesajı Biçimlendirici (src/integrations/youtube/format.js)
 *
 * - Başlık ve açıklama güvenilmez metindir: markdown kaçışı yapılır; @everyone/@here/etiket/davet/bağlantı etkisizleştirilir.
 * - Özel emojiler YALNIZCA embed başlığı/açıklaması/alan değeri ve düğme emojisinde kullanılır;
 *   alt bilgi ve yazar adında düz metin kullanılır (orada özel emoji görünmez).
 * - Varsayılan olarak HİÇ etiket yok; PING_ROLE_ID doluysa yalnızca o rol (parse: []).
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { YOUTUBE: defaultConfig } = require('../../../config/integrations.config');
const { sanitizeShopierUserText } = require('../shopier/format');
const { getTemplate, KIND_LABEL, normalizeKind } = require('./templates');

const FOOTER_TEXT = 'Piyade World • YouTube';
const DESCRIPTION_LIMIT = 4096;

/**
 * "<:ad:kimlik>" biçimini { id, name, animated } nesnesine çevirir (geçersizse null).
 */
function parseCustomEmoji(str) {
  const m = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{15,25})>$/.exec(String(str || '').trim());
  return m ? { animated: m[1] === 'a', name: m[2], id: m[3] } : null;
}

/**
 * Tek özel emojiyi sunucuda doğrular: kimlik VE ad birebir uyuşmalı (başka sunucuya aitse yedeğe düşer).
 */
function resolveOneEmoji(guild, configured, fallback) {
  const parsed = parseCustomEmoji(configured);
  if (!parsed) {
    return { ok: false, formatted: fallback, button: { name: fallback }, reason: 'INVALID_FORMAT', configured: String(configured || '') };
  }
  const found = guild?.emojis?.cache?.get?.(parsed.id) || null;
  if (found && String(found.name) === parsed.name) {
    const animated = Boolean(found.animated);
    return {
      ok: true,
      formatted: `<${animated ? 'a' : ''}:${parsed.name}:${parsed.id}>`,
      button: { id: parsed.id, name: parsed.name, animated },
      reason: null,
      configured,
    };
  }
  return {
    ok: false,
    formatted: fallback,
    button: { name: fallback },
    reason: found ? 'NAME_MISMATCH' : 'NOT_IN_GUILD',
    configured,
  };
}

function resolveEmojis(guild, config = defaultConfig) {
  return {
    yt: resolveOneEmoji(guild, config.EMOJI_YT, config.EMOJI_YT_FALLBACK),
    piyade: resolveOneEmoji(guild, config.EMOJI_PIYADE, config.EMOJI_PIYADE_FALLBACK),
  };
}

/**
 * Başlığı temizler (ping/davet/bağlantı etkisiz, markdown kaçışlı).
 */
function cleanTitle(raw) {
  return sanitizeShopierUserText(raw, 150) || 'Yeni video';
}

/**
 * Açıklama özeti: bağlantılar ve #etiketler tamamen silinir, tek paragraf yapılır, sınırlanır, sonra kaçışlanır.
 */
function cleanExcerpt(raw, maxChars = defaultConfig.DESCRIPTION_MAX_CHARS) {
  let t = String(raw || '')
    .replace(/(?:https?:\/\/|www\.)\S+/gi, ' ')
    .replace(/(?:discord(?:app)?\.com\/invite|discord\.gg|dsc\.gg)\/\S*/gi, ' ')
    .replace(/#[\p{L}\p{N}_]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  if (t.length > maxChars) t = `${t.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
  return sanitizeShopierUserText(t, 0); // 0: ek kısaltma yok (zaten sınırlandı)
}

/**
 * Şablon metnini oluşturur. Kullanıcı kaynaklı değerler (başlık/özet) EN SON yerleştirilir ki
 * içlerindeki "{...}" kalıpları yer tutucu gibi işlenmesin.
 */
function composeDescription({ template, kind, title, excerpt, emojis }) {
  const heading = `### ${title}`;
  const quote = excerpt ? `\n> 💬 ${excerpt}` : '';
  const raw = `${template.intro}\n\n@@HEAD@@\n\n${template.outro}\n\n*${template.en}*`;
  const filled = raw
    .split('{EMOJI_YT}').join(emojis.yt.formatted)
    .split('{EMOJI_PIYADE}').join(emojis.piyade.formatted)
    .split('{kind}').join(KIND_LABEL[normalizeKind(kind)])
    .split('{excerpt}').join('')
    .split('{title}').join('');
  return filled.split('@@HEAD@@').join(`${heading}${quote}`).slice(0, DESCRIPTION_LIMIT);
}

/**
 * Duyuru mesaj yükünü üretir.
 * @param {object} p
 *  video: { videoId, title, description, publishedAt, url }
 *  kind: 'video'|'short'|'live'|'premiere', templateIndex: number
 */
function buildAnnouncementPayload({
  video,
  kind = 'video',
  templateIndex = 0,
  emojis,
  config = defaultConfig,
  channelName = 'Piyade World',
  thumbnailUrl = null,
  durationText = null,
  isTest = false,
}) {
  const k = normalizeKind(kind);
  const { template } = getTemplate(k, templateIndex);
  const title = cleanTitle(video.title);
  const excerpt = cleanExcerpt(video.description, config.DESCRIPTION_MAX_CHARS);
  const videoUrl = `https://www.youtube.com/watch?v=${video.videoId}`;

  const embedTitle = `${isTest ? '🧪 TEST — ' : ''}${emojis.yt.formatted} ${template.title}`.slice(0, 256);
  const embed = new EmbedBuilder()
    .setColor(config.EMBED_COLOR)
    .setTitle(embedTitle)
    .setURL(videoUrl)
    .setDescription(composeDescription({ template, kind: k, title, excerpt, emojis }))
    .setImage(thumbnailUrl || `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg`)
    // Yazar adı ve alt bilgi düz metindir (özel emoji render edilmez)
    .setAuthor({ name: String(channelName || 'Piyade World').slice(0, 100), url: config.CHANNEL_URL })
    .setFooter({ text: FOOTER_TEXT });
  if (video.publishedAt) embed.setTimestamp(new Date(video.publishedAt));
  if (durationText) embed.addFields({ name: '⏱️ Süre / Duration', value: durationText, inline: true });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Videoyu İzle').setURL(videoUrl).setEmoji(emojis.yt.button),
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel('Abone Ol')
      .setURL(`${config.CHANNEL_URL}?sub_confirmation=1`)
      .setEmoji({ name: '🔔' }),
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Kanala Git').setURL(config.CHANNEL_URL).setEmoji(emojis.piyade.button)
  );

  // Etiket: varsayılan HİÇ; yalnızca PING_ROLE_ID doluysa o rol (test mesajında ASLA ping yok)
  const roleId = !isTest && config.PING_ROLE_ID ? String(config.PING_ROLE_ID) : null;
  return {
    content: isTest ? '🧪 **TEST** • Bu bir deneme duyurusudur, gerçek kayıt oluşturulmadı.' : roleId ? `<@&${roleId}>` : '',
    embeds: [embed],
    components: [row],
    allowedMentions: roleId ? { roles: [roleId], users: [], parse: [] } : { roles: [], users: [], parse: [] },
  };
}

module.exports = {
  FOOTER_TEXT,
  parseCustomEmoji,
  resolveOneEmoji,
  resolveEmojis,
  cleanTitle,
  cleanExcerpt,
  composeDescription,
  buildAnnouncementPayload,
};
