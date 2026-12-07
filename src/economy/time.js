/**
 * Europe/Istanbul Takvim ve Saat Yardımcıları (src/economy/time.js)
 *
 * Günlük ödül sıfırlaması, 7 günlük kâr/zarar penceresi, günlük kayıp sınırı
 * ve haftalık/aylık liderlik dönemleri için IANA saat dilimi hesapları.
 * Testler ve simülasyon için her fonksiyon dışarıdan saat (ms) alır.
 */

const DEFAULT_TZ = 'Europe/Istanbul';
const DATE_PARTS_FMT_CACHE = new Map();

function getFormatter(timeZone = DEFAULT_TZ) {
  let fmt = DATE_PARTS_FMT_CACHE.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    DATE_PARTS_FMT_CACHE.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Verilen zaman damgasının Europe/Istanbul takvim bileşenlerini döndürür.
 */
function getZonedDateParts(ms = Date.now(), timeZone = DEFAULT_TZ) {
  const d = new Date(Number(ms));
  const parts = getFormatter(timeZone).formatToParts(d);

  const get = (type) => Number(parts.find((p) => p.type === type)?.value || 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/**
 * 'YYYY-MM-DD' biçiminde takvim günü.
 */
function getIstanbulDay(ms = Date.now(), timeZone = DEFAULT_TZ) {
  const p = getZonedDateParts(ms, timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

/**
 * 'YYYY-MM' biçiminde takvim ayı.
 */
function getIstanbulMonth(ms = Date.now(), timeZone = DEFAULT_TZ) {
  const p = getZonedDateParts(ms, timeZone);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}`;
}

/**
 * Belirtilen günden N gün önceki/sonraki takvim gününü ('YYYY-MM-DD') döndürür.
 */
function shiftCalendarDay(dayStr, deltaDays) {
  const [y, m, d] = String(dayStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays, 12, 0, 0));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Bugün dahil son N takvim gününün ('YYYY-MM-DD') listesini döndürür.
 */
function getRecentIstanbulDays(ms = Date.now(), count = 7, timeZone = DEFAULT_TZ) {
  const today = getIstanbulDay(ms, timeZone);
  const days = [];
  for (let i = 0; i < count; i += 1) {
    days.push(shiftCalendarDay(today, -i));
  }
  return days;
}

/**
 * Europe/Istanbul'daki ISO hafta anahtarını ('YYYY-Www') döndürür.
 */
function getIstanbulWeekKey(ms = Date.now(), timeZone = DEFAULT_TZ) {
  const dayStr = getIstanbulDay(ms, timeZone);
  const [y, m, d] = dayStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const dayNum = date.getUTCDay() || 7; // Pazartesi=1 .. Pazar=7
  date.setUTCDate(date.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * Verilen zamandan sonraki ilk Europe/Istanbul 00:00:00 anının UTC ms değerini döndürür.
 * Sabit +3 varsaymak yerine Intl ile ofseti bularak tam gece yarısını hesaplar.
 */
function getNextIstanbulMidnightMs(ms = Date.now(), timeZone = DEFAULT_TZ) {
  const currentDay = getIstanbulDay(ms, timeZone);
  const nextDay = shiftCalendarDay(currentDay, 1);
  const [ny, nm, nd] = nextDay.split('-').map(Number);

  // Tahmini UTC gece yarısından başlayarak zaman dilimi ofsetini tam olarak eşitle
  let candidate = Date.UTC(ny, nm - 1, nd, 0, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    const z = getZonedDateParts(candidate, timeZone);
    const zonedAsUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second);
    const targetAsUtc = Date.UTC(ny, nm - 1, nd, 0, 0, 0);
    const diff = zonedAsUtc - targetAsUtc;
    if (diff === 0) break;
    candidate -= diff;
  }
  return candidate;
}

/**
 * İki 'YYYY-MM' ay dizgesi arasındaki ay farkını (a - b) döndürür.
 */
function monthDiff(monthA, monthB) {
  const [ay, am] = String(monthA).split('-').map(Number);
  const [by, bm] = String(monthB).split('-').map(Number);
  return (ay - by) * 12 + (am - bm);
}

module.exports = {
  DEFAULT_TZ,
  getZonedDateParts,
  getIstanbulDay,
  getIstanbulMonth,
  shiftCalendarDay,
  getRecentIstanbulDays,
  getIstanbulWeekKey,
  getNextIstanbulMidnightMs,
  monthDiff,
};
