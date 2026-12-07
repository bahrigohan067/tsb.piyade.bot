/**
 * Pi_COİN Kurgusal Borsa Haber ve Olay Motoru (src/economy/market/news.js)
 *
 * - Günde ortalama 25-40 kurgusal haber üretir (NEWS_MAX_PER_HOUR = 10 sınırı).
 * - Aynı şablon + varlık birleşimi 6 saat boyunca tekrarlanmaz.
 * - Öncü haberlerin NEWS_ACCURACY (%65) kadarı yayın SONRASINDA 10-60 dk içinde gerçek yönde
 *   sürüklenme uygular; kalanı gürültü veya "haberi sat" tersine dönüşüdür.
 * - Yayınlanmadan ÖNCE fiyat sızıntısı KESİNLİKLE yoktur (etki yayın anında başlar).
 * - El ile tetiklenen olaylar herkese EVENT_ANNOUNCE_DELAY_MIN (5 dk) önceden duyurulur.
 * - Tüm metinler otomatik sanitize edilir (etiket/ping yok, "Piyasa Yöneticisi 🤖" imzalı).
 */

const crypto = require('crypto');
const { EmbedBuilder } = require('discord.js');

const marketConfig = require('../../../config/market.config');
const { neutralizeMentions, sanitizeTextInput } = require('../../utils/inputSanitizer');
const { defaultRng } = require('./rng');
const { SECTORS } = require('./assets');
const {
  NEWS_TEMPLATES,
  STORY_ARCS,
  GLOBAL_EVENTS,
  COMPANY_STORIES,
} = require('./newsLibrary');

/**
 * Haber metnini ping ve zararlı bağlantılara karşı temizler.
 */
function sanitizeNewsText(text) {
  return neutralizeMentions(sanitizeTextInput(String(text || '')))
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

/**
 * Şablon içindeki {name}, {code}, {sector} yer tutucularını doldurur.
 */
function fillTemplate(str, vars = {}) {
  return sanitizeNewsText(
    String(str || '')
      .replace(/\{name\}/g, vars.name || '')
      .replace(/\{code\}/g, vars.code || '')
      .replace(/\{sector\}/g, vars.sector || '')
  );
}

/**
 * Discord haber kanalına gönderilecek kısa, imzalı ve sanal oyun ibareli embed üretir.
 */
function buildNewsEmbed(newsItem, lang = 'tr') {
  const isEn = lang === 'en';
  const dir = Number(newsItem.displayDir ?? newsItem.announcedDir ?? 0);
  const color =
    newsItem.kind === 'halt'
      ? 0xE74C3C
      : newsItem.kind === 'event'
        ? 0xF39C12
        : dir > 0
          ? 0x2ECC71
          : dir < 0
            ? 0xE74C3C
            : 0x95A5A6;

  const codesStr =
    Array.isArray(newsItem.codes) && newsItem.codes.length > 0
      ? newsItem.codes.map((c) => `\`${c}\``).join(' ')
      : isEn
        ? '`MARKET`'
        : '`PİYASA`';

  const badge =
    newsItem.kind === 'halt'
      ? '🛑'
      : newsItem.kind === 'event'
        ? '📣'
        : newsItem.kind === 'dividend'
          ? '💰'
          : dir > 0
            ? '🟢'
            : dir < 0
              ? '🔴'
              : '⚪';

  const headline = isEn ? newsItem.en || newsItem.tr : newsItem.tr || newsItem.en;
  const disclaimer = isEn ? marketConfig.DISCLAIMERS.EN : marketConfig.DISCLAIMERS.TR;

  return new EmbedBuilder()
    .setColor(color)
    .setTitle(`${badge} ${headline}`.slice(0, 256))
    .setDescription(`${codesStr} • *Piyasa Yöneticisi 🤖*`)
    .setFooter({ text: disclaimer })
    .setTimestamp(newsItem.ts || Date.now());
}

class NewsEngine {
  constructor({ config = marketConfig, rng = defaultRng, nowFn = () => Date.now() } = {}) {
    this.config = config;
    this.rng = rng;
    this.now = nowFn;

    this.history = [];             // En fazla NEWS_HISTORY_MAX (200) haber
    this.recentKeys = new Map();   // key -> lastPublishedMs (6 saat tekrar engeli)
    this.hourlyTimestamps = [];    // Son 1 saatteki yayın zamanları (NEWS_MAX_PER_HOUR)
    this.activeArcs = [];          // Çok aşamalı hikâye dizileri
    this.activeDrifts = [];        // Yayın SONRASI fiyat motoruna uygulanan sürüklenmeler
    this.scheduledManualEvents = []; // 5 dk önceden duyurulup etki bekleyen Developer olayları
    this.activeGlobalEvent = null; // Şu an aktif küresel olay

    // Doğruluk telemetrisi (yalnızca simülasyon/doğrulama için, dış API'ye sızmaz)
    this._accuracyStats = { totalLeading: 0, aligned: 0 };
  }

  /**
   * Dış API'ye güvenle dönecek haber listesini üretir (gizli doğruluk/etki alanları SOYULUR!).
   */
  getPublicNews({ limit = 20, cursor = null } = {}) {
    const max = Math.max(1, Math.min(50, Number(limit) || 20));
    const cursorTs = cursor ? Number(cursor) : null;

    const filtered = this.history.filter((n) => (cursorTs ? n.ts < cursorTs : true));
    const slice = filtered.slice(0, max).map((n) => ({
      id: n.id,
      ts: n.ts,
      kind: n.kind,
      category: n.category,
      codes: n.codes,
      severity: n.severity,
      sentiment: n.displayDir > 0 ? 'positive' : n.displayDir < 0 ? 'negative' : 'neutral',
      tr: n.tr,
      en: n.en,
    }));

    return {
      items: slice,
      nextCursor: filtered.length > max ? String(slice[slice.length - 1].ts) : null,
      hasMore: filtered.length > max,
    };
  }

  /**
   * 6 saatlik tekrar korumasını denetler ve eski kayıtları temizler.
   */
  _isOnRepeatCooldown(key, now) {
    const windowMs = (this.config.NEWS_REPEAT_COOLDOWN_HOURS || 6) * 3600 * 1000;
    for (const [k, ts] of this.recentKeys.entries()) {
      if (now - ts >= windowMs) this.recentKeys.delete(k);
    }
    const prev = this.recentKeys.get(key);
    return Boolean(prev && now - prev < windowMs);
  }

  _canPublishNow(now, { bypassHourlyCap = false } = {}) {
    this.hourlyTimestamps = this.hourlyTimestamps.filter((ts) => now - ts < 3600 * 1000);
    if (bypassHourlyCap) return true;
    return this.hourlyTimestamps.length < (this.config.NEWS_MAX_PER_HOUR || 10);
  }

  _recordPublishedItem(item, { countTowardHourly = true } = {}) {
    const clean = {
      id: item.id || `nw_${crypto.randomBytes(6).toString('hex')}`,
      ts: item.ts || this.now(),
      kind: item.kind || 'news',
      category: item.category || 'company',
      codes: Array.isArray(item.codes) ? [...new Set(item.codes)] : [],
      severity: Math.max(1, Math.min(3, Number(item.severity) || 1)),
      displayDir: Number(item.displayDir) || 0,
      tr: sanitizeNewsText(item.tr),
      en: sanitizeNewsText(item.en || item.tr),
    };

    this.history.unshift(clean);
    const cap = this.config.NEWS_HISTORY_MAX || 200;
    if (this.history.length > cap) {
      this.history = this.history.slice(0, cap);
    }
    if (countTowardHourly) {
      this.hourlyTimestamps.push(clean.ts);
    }
    return clean;
  }

  /**
   * Öncü haberin yayın SONRASI fiyat sürüklenmesini hesaplar (%65 gerçek yön, %35 gürültü/tersine).
   * Sürüklenme her varlığın kendi günlük oynaklığına göre ölçeklenir (Tier 1 dengeli, Tier 3 canlı).
   */
  _attachPostNewsDrift({ codes, announcedDir, severity, now, assets = [] }) {
    if (!announcedDir || codes.length === 0) return null;

    const accuracy = Number(this.config.NEWS_ACCURACY ?? 0.65);
    const isAligned = this.rng.chance(accuracy);
    this._accuracyStats.totalLeading += 1;
    if (isAligned) this._accuracyStats.aligned += 1;

    // Süre: 10-60 dakika arası kriptografik rastgele
    const durationMin = this.rng.randomInt(10, 61);
    const durationMs = durationMin * 60 * 1000;

    let effectiveDir = 0;
    if (isAligned) {
      effectiveDir = announcedDir;
    } else {
      // Kalan %35: yarısı gürültü (0), yarısı "haberi sat" tersine dönüş (-announcedDir)
      effectiveDir = this.rng.chance(0.5) ? 0 : -announcedDir;
    }

    if (effectiveDir === 0) return { isAligned, effectiveDir: 0 };

    const assetMap = new Map();
    for (const a of assets) {
      if (a?.code) assetMap.set(a.code, a);
    }

    const jitter = 0.75 + this.rng.uniform01() * 0.5;
    for (const code of codes) {
      const def = assetMap.get(code);
      const baseSigma = (Number(def?.dailyVol) || 5) / 100;
      const newsSens = def?.specials?.includes('news_sensitive') ? 1.35 : 1.0;
      // Şiddete göre varlığın kendi günlük oynaklığının %26-%46'sı kadar sınırlı sürüklenme
      const totalMove = baseSigma * (0.16 + severity * 0.1) * newsSens * jitter;
      const driftPerDay = (effectiveDir * totalMove) / (durationMs / 86400000);
      this.activeDrifts.push({
        code,
        driftPerDay,
        startsAt: now, // YAYINDAN ÖNCE ASLA BAŞLAMAZ!
        endsAt: now + durationMs,
      });
    }

    return { isAligned, effectiveDir, durationMin };
  }

  /**
   * Belirli bir varlık için şu an aktif olan tüm yayın-sonrası haber sürüklenmelerinin toplamını döndürür.
   */
  getActiveDriftForAsset(code, now = this.now()) {
    let total = 0;
    for (const d of this.activeDrifts) {
      if (d.code === code && now >= d.startsAt && now < d.endsAt) {
        total += d.driftPerDay;
      }
    }
    return total;
  }

  /**
   * Sistem duyurusu/devre kesici/temettü/manuel olay yayını ekler.
   */
  publishSystemBulletin({ kind = 'event', category = 'system', codes = [], severity = 2, displayDir = 0, tr, en, now = this.now() }) {
    return this._recordPublishedItem(
      { kind, category, codes, severity, displayDir, tr, en, ts: now },
      { countTowardHourly: false }
    );
  }

  /**
   * Developer tarafından el ile tetiklenen olayı EVENT_ANNOUNCE_DELAY_MIN (5 dk) önceden duyurur
   * ve gecikme dolunca yürürlüğe girmek üzere sıraya alır.
   */
  scheduleManualEvent({ eventId, now = this.now() }) {
    const def = GLOBAL_EVENTS.find((e) => e.id === String(eventId || '').trim());
    if (!def) {
      return { ok: false, code: 'UNKNOWN_EVENT', error: 'Bilinmeyen olay kimliği.' };
    }

    const delayMin = Number(this.config.EVENT_ANNOUNCE_DELAY_MIN ?? 5);
    const startsAt = now + delayMin * 60 * 1000;
    const endsAt = startsAt + def.durationMin * 60 * 1000;

    const scheduled = {
      id: `evt_${crypto.randomBytes(5).toString('hex')}`,
      eventId: def.id,
      def,
      announcedAt: now,
      startsAt,
      endsAt,
      activated: false,
      manual: true,
    };
    this.scheduledManualEvents.push(scheduled);

    const announcement = this.publishSystemBulletin({
      kind: 'event',
      category: 'manual_event',
      codes: [],
      severity: 3,
      displayDir: def.driftDaily > 0 ? 1 : def.driftDaily < 0 ? -1 : 0,
      tr: `📣 ÖNCEDEN DUYURU (${delayMin} dk sonra başlayacak): ${def.name.tr} — ${def.headline.tr}`,
      en: `📣 ADVANCE NOTICE (starts in ${delayMin}m): ${def.name.en} — ${def.headline.en}`,
      now,
    });

    return {
      ok: true,
      scheduled,
      announcement,
      startsAt,
      endsAt,
    };
  }

  /**
   * Her tick'te çağrılır: süresi dolan sürüklenmeleri temizler, bekleyen manuel olayları zamanında başlatır,
   * hikâye dizilerini ilerletir ve ~25-40 haber/gün temposuyla yeni otonom haber/olay üretir.
   */
  stepTick({ assets, now = this.now(), tickSec = this.config.TICK_SEC || 15 }) {
    const emittedNews = [];
    const emittedEvents = [];

    // 1. Süresi dolan sürüklenmeleri ve biten küresel olayı temizle
    this.activeDrifts = this.activeDrifts.filter((d) => now < d.endsAt);
    if (this.activeGlobalEvent && now >= this.activeGlobalEvent.endsAt) {
      this.activeGlobalEvent = null;
    }

    // 2. Önceden duyurulmuş (5 dk gecikmeli) manuel olayların başlama zamanı geldi mi?
    for (const sched of this.scheduledManualEvents) {
      if (!sched.activated && now >= sched.startsAt) {
        sched.activated = true;
        this.activeGlobalEvent = {
          id: sched.id,
          eventId: sched.eventId,
          def: sched.def,
          startsAt: now,
          endsAt: sched.endsAt,
          manual: true,
        };
        const liveNotice = this.publishSystemBulletin({
          kind: 'event',
          category: 'global_event',
          codes: [],
          severity: 3,
          displayDir: sched.def.driftDaily > 0 ? 1 : sched.def.driftDaily < 0 ? -1 : 0,
          tr: sched.def.headline.tr,
          en: sched.def.headline.en,
          now,
        });
        emittedNews.push(liveNotice);
        emittedEvents.push({
          id: sched.id,
          eventId: sched.eventId,
          name: sched.def.name,
          startsAt: now,
          endsAt: sched.endsAt,
          manual: true,
          bondStepPct: sched.def.bondStepPct || 0,
          regimeTarget: sched.def.regimeTarget || null,
        });
      }
    }
    this.scheduledManualEvents = this.scheduledManualEvents.filter((s) => !s.activated || now < s.endsAt);

    // 3. Aktif çok aşamalı hikâye dizilerini ilerlet
    for (const arc of this.activeArcs) {
      if (now >= arc.nextStageAt && arc.stage < 3) {
        const asset = assets.find((a) => a.code === arc.code);
        if (asset && this._canPublishNow(now)) {
          const idx = arc.stage;
          const trText = fillTemplate(arc.def.tr[idx], { name: asset.name.tr, code: asset.code });
          const enText = fillTemplate(arc.def.en[idx], { name: asset.name.en, code: asset.code });
          const pub = this._recordPublishedItem({
            kind: 'news',
            category: 'storyline',
            codes: [asset.code],
            severity: idx === 2 ? 2 : 1,
            displayDir: arc.def.dir,
            tr: trText,
            en: enText,
            ts: now,
          });
          this._attachPostNewsDrift({
            codes: [asset.code],
            announcedDir: arc.def.dir,
            severity: idx === 2 ? 2 : 1,
            now,
            assets,
          });
          emittedNews.push(pub);
          arc.stage += 1;
          arc.nextStageAt = now + this.rng.randomInt(45, 140) * 60 * 1000;
        }
      }
    }
    this.activeArcs = this.activeArcs.filter((a) => a.stage < 3);

    // 4. Otonom haber üretim olasılığı: günde ortalama ~32 haber -> 32 / (86400 / tickSec)
    const ticksPerDay = 86400 / Math.max(1, tickSec);
    const pNewsTick = 32 / ticksPerDay;
    if (this._canPublishNow(now) && this.rng.chance(pNewsTick) && assets.length > 0) {
      const tradable = assets.filter(
        (a) => !a.specials?.includes('index_top10') && !a.specials?.includes('index_all')
      );
      if (tradable.length > 0) {
        const roll = this.rng.uniform01();

        // %6 olasılıkla küresel olay (aktif başka olay yoksa)
        if (roll < 0.06 && !this.activeGlobalEvent) {
          const ev = this.rng.pick(GLOBAL_EVENTS);
          const repeatKey = `global:${ev.id}`;
          if (!this._isOnRepeatCooldown(repeatKey, now)) {
            this.recentKeys.set(repeatKey, now);
            const endsAt = now + ev.durationMin * 60 * 1000;
            const id = `gev_${crypto.randomBytes(5).toString('hex')}`;
            this.activeGlobalEvent = { id, eventId: ev.id, def: ev, startsAt: now, endsAt, manual: false };
            const pub = this._recordPublishedItem({
              kind: 'event',
              category: 'global_event',
              codes: [],
              severity: 3,
              displayDir: ev.driftDaily > 0 ? 1 : ev.driftDaily < 0 ? -1 : 0,
              tr: ev.headline.tr,
              en: ev.headline.en,
              ts: now,
            });
            emittedNews.push(pub);
            emittedEvents.push({
              id,
              eventId: ev.id,
              name: ev.name,
              startsAt: now,
              endsAt,
              manual: false,
              bondStepPct: ev.bondStepPct || 0,
              regimeTarget: ev.regimeTarget || null,
            });
          }
        } else if (roll < 0.2 && this.activeArcs.length < 3) {
          // %14 olasılıkla yeni 3 aşamalı hikâye dizisi başlat
          const arcDef = this.rng.pick(STORY_ARCS);
          const target = this.rng.pick(tradable);
          const repeatKey = `arc:${arcDef.id}:${target.code}`;
          if (!this._isOnRepeatCooldown(repeatKey, now)) {
            this.recentKeys.set(repeatKey, now);
            const pub = this._recordPublishedItem({
              kind: 'news',
              category: 'storyline',
              codes: [target.code],
              severity: 2,
              displayDir: arcDef.dir,
              tr: fillTemplate(arcDef.tr[0], { name: target.name.tr, code: target.code }),
              en: fillTemplate(arcDef.en[0], { name: target.name.en, code: target.code }),
              ts: now,
            });
            this._attachPostNewsDrift({ codes: [target.code], announcedDir: arcDef.dir, severity: 2, now, assets });
            this.activeArcs.push({
              def: arcDef,
              code: target.code,
              stage: 1,
              nextStageAt: now + this.rng.randomInt(45, 130) * 60 * 1000,
            });
            emittedNews.push(pub);
          }
        } else if (roll < 0.34) {
          // %14 olasılıkla şirkete özgü Piyade lore hikâyesi
          const story = this.rng.pick(COMPANY_STORIES);
          const target = tradable.find((a) => a.code === story.code) || this.rng.pick(tradable);
          const repeatKey = `lore:${story.id}:${target.code}`;
          if (!this._isOnRepeatCooldown(repeatKey, now)) {
            this.recentKeys.set(repeatKey, now);
            const pub = this._recordPublishedItem({
              kind: 'news',
              category: 'company_lore',
              codes: [target.code],
              severity: 2,
              displayDir: story.dir,
              tr: story.tr,
              en: story.en,
              ts: now,
            });
            this._attachPostNewsDrift({ codes: [target.code], announcedDir: story.dir, severity: 2, now, assets });
            emittedNews.push(pub);
          }
        } else {
          // Genel şablon havuzundan (132 şablon x 24 varlık) tekrar etmeyen seçim
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const tpl = this.rng.pick(NEWS_TEMPLATES);
            const target = this.rng.pick(tradable);
            const repeatKey = `tpl:${tpl.id}:${tpl.cat === 'macro' ? 'ALL' : tpl.cat === 'sector' ? target.sector : target.code}`;
            if (this._isOnRepeatCooldown(repeatKey, now)) continue;
            this.recentKeys.set(repeatKey, now);

            const secInfo = SECTORS[target.sector] || { tr: target.sector, en: target.sector };
            const affectedCodes =
              tpl.cat === 'macro'
                ? []
                : tpl.cat === 'sector'
                  ? tradable.filter((a) => a.sector === target.sector).map((a) => a.code)
                  : [target.code];

            const pub = this._recordPublishedItem({
              kind: 'news',
              category: tpl.cat,
              codes: affectedCodes,
              severity: tpl.sev,
              displayDir: tpl.dir,
              tr: fillTemplate(tpl.tr, { name: target.name.tr, code: target.code, sector: secInfo.tr }),
              en: fillTemplate(tpl.en, { name: target.name.en, code: target.code, sector: secInfo.en }),
              ts: now,
            });
            this._attachPostNewsDrift({
              codes: affectedCodes.length > 0 ? affectedCodes : [target.code],
              announcedDir: tpl.dir,
              severity: tpl.sev,
              now,
              assets,
            });
            emittedNews.push(pub);
            break;
          }
        }
      }
    }

    return { emittedNews, emittedEvents };
  }

  /**
   * Simülasyon ve doğrulama testleri için doğruluk istatistiği (dış API'den çağrılmaz).
   */
  getInternalAccuracyStats() {
    const total = this._accuracyStats.totalLeading;
    return {
      totalLeading: total,
      aligned: this._accuracyStats.aligned,
      rate: total > 0 ? this._accuracyStats.aligned / total : 0,
    };
  }

  exportState() {
    return {
      history: this.history.slice(0, this.config.NEWS_HISTORY_MAX || 200),
      hourlyTimestamps: this.hourlyTimestamps.slice(-30),
    };
  }

  importState(raw) {
    if (!raw || typeof raw !== 'object') return;
    if (Array.isArray(raw.history)) {
      this.history = raw.history.slice(0, this.config.NEWS_HISTORY_MAX || 200);
    }
    if (Array.isArray(raw.hourlyTimestamps)) {
      this.hourlyTimestamps = raw.hourlyTimestamps.filter((n) => Number.isFinite(Number(n)));
    }
  }
}

module.exports = {
  NewsEngine,
  GLOBAL_EVENTS,
  NEWS_TEMPLATES,
  STORY_ARCS,
  COMPANY_STORIES,
  sanitizeNewsText,
  buildNewsEmbed,
};
