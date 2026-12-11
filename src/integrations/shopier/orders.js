/**
 * Shopier Sipariş Sorgulama ve Sayfalama Yardımcıları (src/integrations/shopier/orders.js)
 *
 * - Son POLL_LOOKBACK_HOURS (varsayılan 48 saat) içindeki tüm sayfaları (en çok 5 sayfa / 250 sipariş)
 *   Shopier-Pagination-* başlıklarına uyarak birleştirir.
 * - Tarih biçimi Shopier dokümanına göre yyyy-MM-ddTHH:mm:ss+0000 olarak gönderilir.
 */

const { SHOPIER: defaultShopierConfig } = require('../../../config/integrations.config');

/**
 * Milisaniye veya Date nesnesini Shopier API tarih biçimine çevirir (yyyy-MM-ddTHH:mm:ss+0000).
 */
function formatShopierDate(input) {
  const d = input instanceof Date ? input : new Date(Number(input) || Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+0000`
  );
}

/**
 * Shopier tarih dizesini (ör. 2022-07-21T13:24:51+0300) milisaniye zaman damgasına çevirir.
 */
function parseShopierDateMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.floor(raw) : Math.floor(raw * 1000);
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let str = raw.trim();
  // +0300 / -0500 biçimini tüm JS motorları için +03:00 biçimine normalize et
  str = str.replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Son lookbackHours saat içindeki siparişleri tüm sayfaları gezerek çeker ve tekilleştirir.
 * En çok maxPages (5) × pageLimit (50) = 250 sipariş okur.
 */
async function listRecentOrders(
  client,
  {
    lookbackHours = defaultShopierConfig.POLL_LOOKBACK_HOURS || 48,
    maxPages = defaultShopierConfig.POLL_MAX_PAGES || 5,
    pageLimit = defaultShopierConfig.POLL_PAGE_LIMIT || 50,
    nowMs = Date.now(),
  } = {}
) {
  const safeLimit = Math.min(50, Math.max(1, Math.floor(Number(pageLimit) || 50)));
  const safeMaxPages = Math.max(1, Math.floor(Number(maxPages) || 5));
  const startMs = nowMs - Math.max(1, Number(lookbackHours) || 48) * 3600 * 1000;
  const dateStart = formatShopierDate(startMs);
  const dateEnd = formatShopierDate(nowMs + 5 * 60 * 1000); // Saat kayması toleransı

  const seen = new Map();
  let pagesFetched = 0;
  let totalPagesReported = null;
  let totalItemsReported = null;

  for (let page = 1; page <= safeMaxPages; page += 1) {
    const res = await client.listOrders({
      dateStart,
      dateEnd,
      page,
      limit: safeLimit,
      sort: 'dateDesc',
    });
    pagesFetched += 1;

    const items = Array.isArray(res.items) ? res.items : [];
    for (const ord of items) {
      const id = ord && ord.id !== undefined && ord.id !== null ? String(ord.id).trim() : '';
      if (!id) continue;
      if (!seen.has(id)) {
        seen.set(id, { ...ord, id });
      }
    }

    if (res.pagination?.totalPages !== null && res.pagination?.totalPages !== undefined) {
      totalPagesReported = res.pagination.totalPages;
    }
    if (res.pagination?.totalItems !== null && res.pagination?.totalItems !== undefined) {
      totalItemsReported = res.pagination.totalItems;
    }

    // Tüm sayfalar bitti mi?
    if (totalPagesReported !== null && page >= totalPagesReported) {
      break;
    }
    if (items.length < safeLimit) {
      break;
    }
  }

  // Kronolojik sırayla (eskiden yeniye) döndür ki kaçan siparişler sırayla bildirilsin
  const orders = [...seen.values()].sort((a, b) => {
    const ta = parseShopierDateMs(a.dateCreated) || 0;
    const tb = parseShopierDateMs(b.dateCreated) || 0;
    return ta - tb;
  });

  return {
    orders,
    pagesFetched,
    totalPagesReported,
    totalItemsReported,
    truncated: totalPagesReported !== null && totalPagesReported > safeMaxPages,
  };
}

/**
 * Tekil siparişi API'den güvenli biçimde çeker.
 */
async function getOrder(client, orderId) {
  const data = await client.getOrder(orderId);
  if (!data || data.id === undefined || data.id === null) return null;
  return { ...data, id: String(data.id).trim() };
}

module.exports = {
  formatShopierDate,
  parseShopierDateMs,
  listRecentOrders,
  getOrder,
};
