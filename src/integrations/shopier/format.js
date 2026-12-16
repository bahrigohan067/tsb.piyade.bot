/**
 * Shopier Bildirim Embed & Mesaj Biçimlendirici (src/integrations/shopier/format.js)
 *
 * KİŞİSEL VERİ AZLIĞI ve PİNG GÜVENLİĞİ:
 * - Müşteri adı yalnızca "Ad S." biçiminde gösterilir; e-posta, telefon, adres,
 *   TC kimlik ve vergi no ASLA yazılmaz (SHOW_CONTACT=true olsa bile yalnızca e-posta/telefon).
 * - Tüm kullanıcı kaynaklı metinlerde (not, ürün adı, seçenek, müşteri adı, indirim)
 *   @, @everyone, @here, <@...>, <@&...>, <#...>, discord.gg ve URL kalıpları etkisizleştirilir
 *   ve Discord markdown karakterleri kaçışlanır.
 * - Altbilgide özel emoji bulunmaz ("Piyade World • Shopier Sipariş").
 * - Embed sınırlarına kesinlikle uyulur (alan <= 1024, toplam <= 6000).
 */

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const rootConfig = require('../../../config');
const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');
const { parseShopierDateMs } = require('./orders');

/**
 * Yönetim sunucusunda mağaza bildirimi için aktif etiket kipini ve allowedMentions nesnesini çözer.
 * Ana sunucunun PING_ROLE_IDS rolleri yönetim sunucusunda çalışmadığından MANAGEMENT_PING.STORE_MODE esas alınır.
 */
function resolveStorePing(cfg = defaultShopierConfig) {
  const mp = cfg?.MANAGEMENT_PING || rootConfig.MANAGEMENT_PING || {};
  const rawMode = String(mp.STORE_MODE || '').toLowerCase();
  const storeRoleIds = Array.isArray(mp.STORE_ROLE_IDS)
    ? mp.STORE_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
    : [];

  if (rawMode === 'none') {
    return { mode: 'none', mentionsStr: '', allowedMentions: { roles: [], users: [], parse: [] } };
  }
  if (rawMode === 'roles' || (storeRoleIds.length > 0 && rawMode !== 'everyone')) {
    if (storeRoleIds.length === 0) {
      return { mode: 'roles', mentionsStr: '', allowedMentions: { roles: [], users: [], parse: [] } };
    }
    return {
      mode: 'roles',
      mentionsStr: ` ${storeRoleIds.map((id) => `<@&${id}>`).join(' ')}`,
      allowedMentions: { roles: storeRoleIds, users: [], parse: [] },
    };
  }
  return {
    mode: 'everyone',
    mentionsStr: ' @everyone',
    allowedMentions: { parse: ['everyone'] },
  };
}

const FOOTER_TEXT = 'Piyade World • Shopier Sipariş';
const FIELD_MAX = 1024;
const EMBED_TOTAL_SAFE_MAX = 5800;

/**
 * Kullanıcıdan gelen metinleri Discord ping/mention/davet/bağlantı ve markdown enjeksiyonuna karşı temizler.
 */
function sanitizeShopierUserText(raw, maxLen = 300) {
  if (raw === null || raw === undefined) return '';
  let text = String(raw)
    // Kontrol karakterlerini temizle (satır sonlarını tek boşluğa indir)
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) return '';

  // Discord etiketleri ve tüm @ kalıplarını sıfır genişlikli karakterle etkisizleştir
  text = text
    .replace(/<@([!&]?\d+)>/g, '<\u200B@$1>')
    .replace(/<#(\d+)>/g, '<\u200B#$1>')
    .replace(/@(everyone|here)/gi, '@\u200B$1')
    .replace(/@/g, '@\u200B');

  // Discord davet bağlantıları ve tüm HTTP/WWW bağlantıları etkisizleştir
  text = text
    .replace(/(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg)\/\S*/gi, '[davet engellendi]')
    .replace(/https?:\/\/\S+/gi, '[bağlantı engellendi]')
    .replace(/\bwww\.\S+/gi, '[bağlantı engellendi]');

  // Markdown karakterlerini kaçışla
  text = text.replace(/([\\*_~`>|[\]])/g, '\\$1');

  if (maxLen > 0 && text.length > maxLen) {
    return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return text;
}

/**
 * Kod bloğu içi kısa kimlik temizleyici (backtick/ping yok).
 */
function sanitizeShortCode(raw, maxLen = 40) {
  const cleaned = String(raw || '')
    .replace(/[\u0000-\u001F\u007F`<>@]/g, '')
    .trim();
  if (!cleaned) return '-';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Sayısal tutarı TR biçiminde para birimi sembolüyle biçimlendirir (ör. "1.250,00 ₺").
 */
function formatShopierMoney(rawAmount, currency = 'TRY') {
  const cur = String(currency || 'TRY').trim().toUpperCase();
  const num = Number(String(rawAmount ?? '0').replace(',', '.'));
  const safeNum = Number.isFinite(num) ? num : 0;

  let formattedNum;
  try {
    formattedNum = new Intl.NumberFormat('tr-TR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(safeNum);
  } catch {
    formattedNum = safeNum.toFixed(2).replace('.', ',');
  }

  const symbols = {
    TRY: '₺',
    TL: '₺',
    USD: '$',
    EUR: '€',
    GBP: '£',
  };
  const sym = symbols[cur] || cur;
  return `${formattedNum} ${sym}`;
}

/**
 * Müşteri adını gizlilik ilkesiyle "Ad S." biçimine çevirir (soyadın yalnızca baş harfi).
 */
function formatCustomerPrivacyName(order) {
  const ship = order?.shippingInfo && typeof order.shippingInfo === 'object' ? order.shippingInfo : {};
  const bill = order?.billingInfo && typeof order.billingInfo === 'object' ? order.billingInfo : {};
  const firstRaw = String(ship.firstName || bill.firstName || '').trim();
  const lastRaw = String(ship.lastName || bill.lastName || '').trim();

  const first = sanitizeShopierUserText(firstRaw, 40);
  const lastInitial = lastRaw ? sanitizeShopierUserText(lastRaw.slice(0, 1).toLocaleUpperCase('tr-TR'), 4) : '';

  if (first && lastInitial) return `${first} ${lastInitial}.`;
  if (first) return first;
  if (lastInitial) return `${lastInitial}.`;
  return 'Belirtilmemiş';
}

/**
 * Ödeme durumunu etiket çipine ve ping kararına çevirir.
 */
function describePaymentStatus(rawPaymentStatus) {
  const norm = String(rawPaymentStatus || '').trim().toLowerCase();
  if (norm === 'paid' || norm === 'succeeded' || norm === 'success') {
    return { label: '✅ Ödendi', kind: 'paid' };
  }
  if (norm === 'unpaid' || norm === 'pending' || norm === 'waiting') {
    return { label: '⏳ Bekliyor', kind: 'unpaid' };
  }
  if (norm === 'failed' || norm === 'cancelled' || norm === 'canceled' || norm === 'declined' || norm === 'void') {
    return { label: '❌ Başarısız', kind: 'failed' };
  }
  if (norm === 'refunded' || norm === 'partial_refunded') {
    return { label: '↩️ İade Edildi', kind: 'refunded' };
  }
  if (!norm) {
    return { label: 'ℹ️ Bilinmiyor', kind: 'unknown' };
  }
  return { label: `ℹ️ ${sanitizeShopierUserText(rawPaymentStatus, 40)}`, kind: 'unknown' };
}

/**
 * Sipariş karşılama (fulfillment) durumunu okunur metne çevirir.
 */
function describeOrderStatus(rawStatus) {
  const norm = String(rawStatus || '').trim().toLowerCase();
  if (norm === 'fulfilled' || norm === 'completed') return '📦 Tamamlandı';
  if (norm === 'unfulfilled' || norm === 'open') return '⏳ Hazırlanıyor';
  if (norm === 'cancelled' || norm === 'canceled') return '❌ İptal';
  if (!norm) return '⏳ Hazırlanıyor';
  return `ℹ️ ${sanitizeShopierUserText(rawStatus, 40)}`;
}

/**
 * Ödeme yöntemini Türkçe metne çevirir.
 */
function describePaymentMethod(rawMethod) {
  const norm = String(rawMethod || '').trim().toLowerCase();
  if (norm === 'creditcard' || norm === 'credit_card') return 'Kredi Kartı';
  if (norm === 'debitcard' || norm === 'debit_card') return 'Banka Kartı';
  if (!norm) return 'Belirtilmemiş';
  return sanitizeShopierUserText(rawMethod, 40);
}

/**
 * Bu sipariş için 5 rolün etiketlenip etiketlenmeyeceğine karar verir.
 * - Ödeme başarısız/iptal ise ping YOK.
 * - Ödeme bekliyor (unpaid) ise PING_ON_UNPAID ayarına bakar (varsayılan true).
 * - Ödendi veya normal yeni sipariş ise ping VAR.
 */
function shouldPingForOrder(order, config = defaultShopierConfig) {
  const pay = describePaymentStatus(order?.paymentStatus);
  const ordStatus = String(order?.status || '').trim().toLowerCase();
  if (pay.kind === 'failed' || ordStatus === 'cancelled' || ordStatus === 'canceled') {
    return false;
  }
  if (pay.kind === 'unpaid') {
    return Boolean(config.PING_ON_UNPAID);
  }
  return true;
}

/**
 * Ürün satırlarını (en çok MAX_ITEMS_SHOWN, kalan "+N ürün daha") ve toplam adedi oluşturur.
 */
function formatLineItemsField(order, config = defaultShopierConfig) {
  const items = Array.isArray(order?.lineItems) ? order.lineItems : [];
  const maxShown = Math.max(1, Number(config.MAX_ITEMS_SHOWN) || 8);
  const currency = order?.currency || 'TRY';

  if (items.length === 0) {
    return { text: '• Ürün detayı bulunamadı', totalQty: 0 };
  }

  let totalQty = 0;
  for (const it of items) {
    const q = Math.max(1, Math.floor(Number(it?.quantity) || 1));
    totalQty += q;
  }

  const lines = [];
  const shown = items.slice(0, maxShown);
  for (const it of shown) {
    const title = sanitizeShopierUserText(it?.title || 'Ürün', 80) || 'Ürün';
    const qty = Math.max(1, Math.floor(Number(it?.quantity) || 1));
    const linePrice = it?.total !== undefined && it?.total !== null ? it.total : it?.price;
    const priceStr = linePrice !== undefined && linePrice !== null ? formatShopierMoney(linePrice, currency) : '';
    let line = `• **${title}** ×${qty}${priceStr ? ` — ${priceStr}` : ''}`;

    // Seçenek / varyasyon bilgisi
    const details = [];
    if (Array.isArray(it?.selection)) {
      for (const sel of it.selection) {
        if (!sel || typeof sel !== 'object') continue;
        const vTitle = sanitizeShopierUserText(sel.variationTitle || '', 30);
        const sTitle = sanitizeShopierUserText(sel.title || '', 40);
        if (vTitle && sTitle) details.push(`${vTitle}: ${sTitle}`);
        else if (sTitle) details.push(sTitle);
      }
    }
    if (Array.isArray(it?.options)) {
      for (const opt of it.options) {
        if (!opt || typeof opt !== 'object') continue;
        const oTitle = sanitizeShopierUserText(opt.title || '', 40);
        if (oTitle) details.push(oTitle);
      }
    }
    if (details.length > 0) {
      line += `\n  ↳ *${details.join(', ')}*`;
    }
    lines.push(line);
  }

  const remaining = items.length - shown.length;
  if (remaining > 0) {
    lines.push(`*+${remaining} ürün daha*`);
  }

  // Discord embed alan sınırı (<= 1024 karakter)
  let joined = lines.join('\n');
  if (joined.length > FIELD_MAX) {
    const kept = [];
    let len = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const suffixReserve = 30;
      const cand = lines[i];
      if (len + cand.length + 1 > FIELD_MAX - suffixReserve) {
        const rest = items.length - i;
        if (rest > 0) kept.push(`*+${rest} ürün daha*`);
        break;
      }
      kept.push(cand);
      len += cand.length + 1;
    }
    joined = kept.join('\n').slice(0, FIELD_MAX);
  }

  return { text: joined, totalQty };
}

/**
 * Tutar dökümünü (ara toplam, kargo, indirim, TOPLAM) üretir.
 */
function formatTotalsField(order) {
  const currency = order?.currency || 'TRY';
  const totals = order?.totals && typeof order.totals === 'object' ? order.totals : {};
  const lines = [];

  if (totals.subtotal !== undefined && totals.subtotal !== null && totals.subtotal !== '') {
    lines.push(`Ara Toplam: ${formatShopierMoney(totals.subtotal, currency)}`);
  }
  const shipNum = Number(String(totals.shipping ?? '0').replace(',', '.'));
  if (Number.isFinite(shipNum) && shipNum > 0) {
    lines.push(`Kargo: ${formatShopierMoney(shipNum, currency)}`);
  }
  const discNum = Number(String(totals.discount ?? '0').replace(',', '.'));
  if (Number.isFinite(discNum) && discNum > 0) {
    lines.push(`İndirim: -${formatShopierMoney(discNum, currency)}`);
  }
  const totalVal = totals.total !== undefined && totals.total !== null ? totals.total : totals.subtotal ?? 0;
  lines.push(`**TOPLAM: ${formatShopierMoney(totalVal, currency)}**`);
  return {
    text: lines.join('\n').slice(0, FIELD_MAX),
    totalFormatted: formatShopierMoney(totalVal, currency),
  };
}

/**
 * Sipariş buton satırını oluşturur (Claim / Unclaim / Tamamlandı).
 */
function buildOrderActionRow({ orderId, claimedBy = null, completedAt = null, disabled = false, config = defaultShopierConfig }) {
  if (!config.CLAIM_BUTTONS || completedAt) return [];
  const safeId = sanitizeShortCode(orderId, 64);

  const firstBtn = claimedBy
    ? new ButtonBuilder()
        .setCustomId(`shop_unclaim:${safeId}`)
        .setLabel('Bırak')
        .setEmoji('↩️')
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(Boolean(disabled))
    : new ButtonBuilder()
        .setCustomId(`shop_claim:${safeId}`)
        .setLabel('İlgileniyorum')
        .setEmoji('🙋')
        .setStyle(ButtonStyle.Primary)
        .setDisabled(Boolean(disabled));

  const doneBtn = new ButtonBuilder()
    .setCustomId(`shop_done:${safeId}`)
    .setLabel('Tamamlandı')
    .setEmoji('✅')
    .setStyle(ButtonStyle.Success)
    .setDisabled(Boolean(disabled));

  return [new ActionRowBuilder().addComponents(firstBtn, doneBtn)];
}

/**
 * Embed toplam karakter uzunluğunun 6000 sınırını aşmamasını garanti eder.
 */
function enforceEmbedTotalLimit(embed) {
  const json = embed.toJSON();
  const calcLen = (e) => {
    let n = 0;
    if (e.title) n += e.title.length;
    if (e.description) n += e.description.length;
    if (e.footer?.text) n += e.footer.text.length;
    if (e.author?.name) n += e.author.name.length;
    if (Array.isArray(e.fields)) {
      for (const f of e.fields) {
        n += (f.name || '').length + (f.value || '').length;
      }
    }
    return n;
  };
  if (calcLen(json) <= EMBED_TOTAL_SAFE_MAX) return embed;

  // Uzun alanları sondan başlayarak güvenli biçimde kısalt
  const fields = (json.fields || []).map((f) => ({ ...f }));
  for (let i = fields.length - 1; i >= 0 && calcLen({ ...json, fields }) > EMBED_TOTAL_SAFE_MAX; i -= 1) {
    if (fields[i].value.length > 200) {
      fields[i].value = `${fields[i].value.slice(0, 197)}…`;
    }
  }
  embed.setFields(fields);
  return embed;
}

/**
 * Yeni sipariş veya güncelleme bildirimi için Discord mesaj yükünü üretir.
 */
function buildOrderNotificationPayload({
  order,
  record = null,
  moneyEmoji = defaultShopierConfig.EMOJI_FALLBACK,
  config = defaultShopierConfig,
  isTest = false,
  testPing = false,
  claimedByName = null,
  completedByName = null,
} = {}) {
  const shouldPing = isTest ? Boolean(testPing) : shouldPingForOrder(order, config);
  const storePing = shouldPing
    ? resolveStorePing(config)
    : { mentionsStr: '', allowedMentions: { roles: [], users: [], parse: [] } };

  const content = isTest
    ? `🧪 **TEST BİLDİRİMİ** • ${moneyEmoji} **YENİ SİPARİŞ GELDİ!**${storePing.mentionsStr}`
    : `${moneyEmoji} **YENİ SİPARİŞ GELDİ!**${storePing.mentionsStr}`;

  const allowedMentions = storePing.allowedMentions;

  const createdMs = parseShopierDateMs(order?.dateCreated) || record?.orderCreatedAt || Date.now();
  const createdUnix = Math.floor(createdMs / 1000);
  const { text: itemsText, totalQty } = formatLineItemsField(order, config);
  const { text: totalsText, totalFormatted } = formatTotalsField(order);
  const payInfo = describePaymentStatus(order?.paymentStatus);
  const orderStatusLabel = describeOrderStatus(order?.status);
  const methodLabel = describePaymentMethod(order?.paymentMethod);
  const instLabel = order?.installments ? 'Taksitli' : 'Tek çekim';
  const safeOrderId = sanitizeShortCode(order?.id || 'Bilinmiyor', 40);

  const isCompleted = Boolean(record?.completedAt);
  const embedColor = isCompleted ? config.DONE_COLOR : config.EMBED_COLOR;
  const title = isTest ? `🧪 TEST — ${moneyEmoji} Yeni Sipariş Geldi!` : `${moneyEmoji} Yeni Sipariş Geldi!`;

  const descParts = [
    `**${totalFormatted}** • ${totalQty || 1} ürün`,
    `Sipariş saati: <t:${createdUnix}:F> (<t:${createdUnix}:R>)`,
  ];
  if (isTest) {
    descParts.unshift('*(Bu bir test bildirimidir; gerçek sipariş kaydı oluşturulmamıştır.)*');
  }

  const fields = [
    {
      name: '🧾 Sipariş No',
      value: `\`#${safeOrderId}\``,
      inline: true,
    },
    {
      name: '👤 Müşteri',
      value: formatCustomerPrivacyName(order),
      inline: true,
    },
    {
      name: '💳 Ödeme',
      value: `${methodLabel} • ${instLabel}\n${payInfo.label} • ${orderStatusLabel}`,
      inline: false,
    },
    {
      name: '🛍️ Ürünler',
      value: itemsText,
      inline: false,
    },
    {
      name: '💰 Tutar',
      value: totalsText,
      inline: false,
    },
  ];

  // Müşteri notu (varsa — NOTE_MAX_CHARS sınırıyla ve ping/markdown temizliğiyle)
  const rawNote = typeof order?.note === 'string' ? order.note.trim() : '';
  if (rawNote) {
    const safeNote = sanitizeShopierUserText(rawNote, Number(config.NOTE_MAX_CHARS) || 300);
    if (safeNote) {
      fields.push({
        name: '📝 Müşteri Notu',
        value: `${safeNote}\n*💡 Müşteri Discord adını notta yazmış olabilir.*`.slice(0, FIELD_MAX),
        inline: false,
      });
    }
  }

  // İndirim kodu / otomatik indirim (varsa)
  const discounts = Array.isArray(order?.discounts) ? order.discounts.filter(Boolean) : [];
  if (discounts.length > 0) {
    const discLines = discounts.slice(0, 5).map((d) => {
      const label = d.method === 'automaticDiscount' ? 'Otomatik İndirim' : 'İndirim Kodu';
      const codeVal = sanitizeShortCode(d.code || d.title || d.id || '', 40);
      return `• ${label}: \`${codeVal}\``;
    });
    fields.push({
      name: '🏷️ İndirim Kodu',
      value: discLines.join('\n').slice(0, FIELD_MAX),
      inline: false,
    });
  }

  // İsteğe bağlı iletişim bilgisi (SHOW_CONTACT varsayılan false; true ise YALNIZCA e-posta/telefon, adres/TC ASLA yok)
  if (config.SHOW_CONTACT === true) {
    const ship = order?.shippingInfo || {};
    const bill = order?.billingInfo || {};
    const emailRaw = String(ship.email || bill.email || '').trim();
    const phoneRaw = String(ship.phone || bill.phone || '').trim();
    const contactLines = [];
    if (emailRaw) {
      // E-posta okunabilir kalsın ama ping/backtick/kontrol karakteri içermesin
      const safeEmail = emailRaw
        .replace(/[\u0000-\u001F\u007F`<>]/g, '')
        .replace(/@(everyone|here)/gi, '@\u200B$1')
        .slice(0, 100);
      if (safeEmail) contactLines.push(`📧 \`${safeEmail}\``);
    }
    if (phoneRaw) contactLines.push(`📞 ${sanitizeShopierUserText(phoneRaw, 40)}`);
    if (contactLines.length > 0) {
      fields.push({
        name: '📇 İletişim',
        value: contactLines.join('\n').slice(0, FIELD_MAX),
        inline: false,
      });
    }
  }

  // İlgilenen / Tamamlandı durum alanları (etiketsiz üye adıyla)
  if (record?.claimedBy && claimedByName && !isCompleted) {
    fields.push({
      name: '🙋 İlgilenen',
      value: sanitizeShopierUserText(claimedByName, 64),
      inline: true,
    });
  }
  if (isCompleted) {
    const doneUnix = Math.floor(record.completedAt / 1000);
    const doneBy = sanitizeShopierUserText(completedByName || claimedByName || 'Yetkili', 64);
    fields.push({
      name: '✅ Sipariş İşlendi',
      value: `✅ Tamamlandı • ${doneBy} • <t:${doneUnix}:R>`,
      inline: false,
    });
  }

  const embed = new EmbedBuilder()
    .setColor(embedColor)
    .setTitle(title)
    .setDescription(descParts.join('\n'))
    .addFields(fields)
    .setFooter({ text: FOOTER_TEXT })
    .setTimestamp(new Date(createdMs));

  enforceEmbedTotalLimit(embed);

  const components = buildOrderActionRow({
    orderId: isTest ? 'test' : order?.id || 'unknown',
    claimedBy: record?.claimedBy || null,
    completedAt: record?.completedAt || null,
    disabled: Boolean(isTest),
    config,
  });

  return {
    content,
    embeds: [embed],
    components,
    allowedMentions,
  };
}

/**
 * İade talebi (refund.requested) turuncu bildirim mesajını oluşturur.
 */
function buildRefundNotificationPayload({ refund, order = null, config = defaultShopierConfig } = {}) {
  const shouldPing = Boolean(config.REFUND_PING);
  const storePing = shouldPing
    ? resolveStorePing(config)
    : { mentionsStr: '', allowedMentions: { roles: [], users: [], parse: [] } };

  const orderId = sanitizeShortCode(refund?.orderId || order?.id || 'Bilinmiyor', 40);
  const refundId = sanitizeShortCode(refund?.id || '-', 40);
  const currency = refund?.currency || order?.currency || 'TRY';
  const totalVal = refund?.total ?? order?.totals?.total ?? 0;
  const totalStr = formatShopierMoney(totalVal, currency);

  const typeLabel = refund?.type === 'partial' ? 'Kısmi İade' : refund?.type === 'full' ? 'Tam İade' : 'İade';
  const statusMap = {
    pending: '⏳ Bekliyor',
    succeeded: '✅ Tamamlandı',
    failed: '❌ Başarısız',
  };
  const statusLabel = statusMap[String(refund?.status || '').toLowerCase()] || sanitizeShopierUserText(refund?.status || 'Bekliyor', 40);

  const fields = [
    { name: '🧾 Sipariş No', value: `\`#${orderId}\``, inline: true },
    { name: '💰 İade Tutarı', value: `**${totalStr}** (${typeLabel})`, inline: true },
    { name: '📌 Durum', value: statusLabel, inline: true },
  ];
  if (refundId !== '-') {
    fields.push({ name: '🔖 İade No', value: `\`${refundId}\``, inline: true });
  }
  const rawNote = typeof refund?.note === 'string' ? refund.note.trim() : '';
  if (rawNote) {
    fields.push({
      name: '📝 İade Notu / Sebep',
      value: sanitizeShopierUserText(rawNote, Number(config.NOTE_MAX_CHARS) || 300),
      inline: false,
    });
  }

  const tsMs = parseShopierDateMs(refund?.dateCreated) || Date.now();
  const embed = new EmbedBuilder()
    .setColor(config.REFUND_COLOR)
    .setTitle('↩️ İade Talebi')
    .setDescription(`Sipariş \`#${orderId}\` için yeni iade talebi bildirildi.`)
    .addFields(fields)
    .setFooter({ text: FOOTER_TEXT })
    .setTimestamp(new Date(tsMs));

  return {
    content: `↩️ **İADE TALEBİ GELDİ!**${storePing.mentionsStr}`,
    embeds: [embed],
    allowedMentions: storePing.allowedMentions,
  };
}

/**
 * Watchdog bağlantı kesintisi veya düzelme bildirim yükünü üretir.
 */
function buildWatchdogAlertPayload({ reason = 'Bilinmeyen hata', isRecovered = false, config = defaultShopierConfig } = {}) {
  if (isRecovered) {
    const embed = new EmbedBuilder()
      .setColor(config.DONE_COLOR)
      .setTitle('✅ Shopier Bağlantısı Düzeldi')
      .setDescription('Shopier API bağlantısı yeniden sağlıklı. Kesinti sırasında kaçan siparişler yoklamayla kontrol ediliyor.')
      .setFooter({ text: FOOTER_TEXT })
      .setTimestamp();
    return {
      content: '✅ **Shopier bağlantısı düzeldi.**',
      embeds: [embed],
      allowedMentions: { roles: [], users: [], parse: [] },
    };
  }

  const pingRoles =
    Array.isArray(config?.ALERT_PING_ROLE_IDS) && config.ALERT_PING_ROLE_IDS.length > 0
      ? config.ALERT_PING_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
      : config?.ALERT_PING_ROLE_ID
        ? [String(config.ALERT_PING_ROLE_ID).trim()].filter(Boolean)
        : [];
  const pingPrefix = pingRoles.length > 0 ? `${pingRoles.map((r) => `<@&${r}>`).join(' ')} ` : '';
  const safeReason = sanitizeShortCode(reason, 80);
  const embed = new EmbedBuilder()
    .setColor(config.REFUND_COLOR)
    .setTitle('⚠️ Shopier Bağlantı Uyarısı')
    .setDescription(
      `⚠️ Shopier bağlantısı bozuk: \`${safeReason}\`. Siparişler bildirilemiyor olabilir. \`SHOPIER_TOKEN\` ayarını kontrol edin.`
    )
    .setFooter({ text: FOOTER_TEXT })
    .setTimestamp();

  return {
    content: `${pingPrefix}⚠️ Shopier bağlantısı bozuk: \`${safeReason}\`. Siparişler bildirilemiyor olabilir. SHOPIER_TOKEN'ı kontrol edin.`,
    embeds: [embed],
    allowedMentions: { roles: pingRoles, users: [], parse: [] },
  };
}

/**
 * Gönderim kalıcı hata uyarısı (yalnızca sipariş kimliği, tutar ve hata kodu — KİŞİSEL VERİ YOK).
 */
function buildPermanentSendErrorPayload({ orderId, total, currency, errorCode, config = defaultShopierConfig } = {}) {
  const safeId = sanitizeShortCode(orderId, 40);
  const safeCode = sanitizeShortCode(errorCode || 'DISCORD_ERROR', 40);
  const totalStr = total !== null && total !== undefined ? formatShopierMoney(total, currency || 'TRY') : '-';
  const pingRoles =
    Array.isArray(config?.ALERT_PING_ROLE_IDS) && config.ALERT_PING_ROLE_IDS.length > 0
      ? config.ALERT_PING_ROLE_IDS.map((r) => String(r).trim()).filter(Boolean)
      : config?.ALERT_PING_ROLE_ID
        ? [String(config.ALERT_PING_ROLE_ID).trim()].filter(Boolean)
        : [];
  const pingPrefix = pingRoles.length > 0 ? `${pingRoles.map((r) => `<@&${r}>`).join(' ')} ` : '';

  return {
    content: `${pingPrefix}⚠️ Sipariş bildirimi gönderilemedi (\`${safeCode}\`) • Sipariş: \`#${safeId}\` • Tutar: **${totalStr}** *(Kuyruk 24 saat boyunca yeniden deneyecek.)*`,
    allowedMentions: { roles: pingRoles, users: [], parse: [] },
  };
}

/**
 * /entegrasyon shopier test için örnek sahte sipariş nesnesi üretir (gerçek kayıt açılmaz).
 */
function buildSampleTestOrder(nowMs = Date.now()) {
  return {
    id: 'TEST-1042',
    status: 'unfulfilled',
    paymentStatus: 'paid',
    installments: false,
    dateCreated: new Date(nowMs).toISOString(),
    currency: 'TRY',
    paymentMethod: 'creditCard',
    totals: {
      subtotal: '250.00',
      shipping: '0.00',
      discount: '0.00',
      total: '250.00',
    },
    discounts: [],
    shippingInfo: {
      firstName: 'Örnek',
      lastName: 'Müşteri',
    },
    note: 'Discord adım: ornek_uye (test notu)',
    lineItems: [
      {
        productId: 'test_prod_1',
        title: 'Örnek Piyade Paketi',
        type: 'digital',
        selection: [{ id: 's1', variationTitle: 'Paket', title: 'Standart' }],
        options: [],
        quantity: 1,
        price: '250.00',
        total: '250.00',
      },
    ],
  };
}

module.exports = {
  FOOTER_TEXT,
  resolveStorePing,
  sanitizeShopierUserText,
  sanitizeShortCode,
  formatShopierMoney,
  formatCustomerPrivacyName,
  describePaymentStatus,
  describeOrderStatus,
  describePaymentMethod,
  shouldPingForOrder,
  formatLineItemsField,
  formatTotalsField,
  buildOrderActionRow,
  buildOrderNotificationPayload,
  buildRefundNotificationPayload,
  buildWatchdogAlertPayload,
  buildPermanentSendErrorPayload,
  buildSampleTestOrder,
};
