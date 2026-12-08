/**
 * Pi_COİN Kanıtlanabilir Adil Rastgelelik Motoru — Provably Fair (src/economy/games/provablyFair.js)
 *
 * KESİN İLKELER:
 * - Yalnızca Node.js yerleşik crypto modülü (crypto.randomBytes, crypto.createHash, crypto.createHmac).
 * - Math.random KESİNLİKLE YASAKTIR.
 * - Her turda 32 baytlık kriptografik sunucu tohumu (serverSeed) üretilir ve özeti (SHA-256 commitHash)
 *   tur BAŞINDA kullanıcıya verilir (defterde yalnızca commitHash + roundId tutulur).
 * - Tüm oyun sonuçları (yazı-tura, slot makaraları, blackjack destesi, roket çöküş noktası,
 *   mayın konumları, çark dilimi, piyango çekilişi, düello kazananı) yalnızca
 *   HMAC-SHA256(serverSeed, `${acct}:${nonce}:${game}`) deterministik akışından türetilir.
 * - Sonuçlar bakiye, geçmiş, seri, kimlik veya role göre ASLA değiştirilmez.
 */

const crypto = require('crypto');

const gamesConfig = require('../../../config/games.economy.config');

const TWO_POW_52 = 4503599627370496; // 2^52

/**
 * 32 bayt kriptografik sunucu tohumu (64 hex karakter) ve SHA-256 özetini üretir.
 */
function generateServerSeedCommit() {
  const serverSeed = crypto.randomBytes(32).toString('hex');
  const commitHash = sha256Hex(serverSeed);
  return { serverSeed, commitHash };
}

/**
 * Verilen metnin SHA-256 hex özetini hesaplar.
 */
function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

/**
 * Kriptografik benzersiz tur / oturum / düello kimliği üretir.
 */
function generateRoundId(prefix = 'rnd') {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * HMAC-SHA256(serverSeed, `${acct}:${nonce}:${game}:${counter}`) tabanlı deterministik bayt akışı.
 */
function createFairStream({ serverSeed, acct, nonce, game }) {
  const seed = String(serverSeed || '');
  const baseMessage = `${String(acct)}:${String(nonce)}:${String(game)}`;
  let counter = 0;
  let buffer = Buffer.alloc(0);
  let offset = 0;

  function ensureBytes(needed) {
    while (buffer.length - offset < needed) {
      const block = crypto
        .createHmac('sha256', seed)
        .update(`${baseMessage}:${counter}`)
        .digest();
      counter += 1;
      buffer = offset === 0 ? Buffer.concat([buffer, block]) : Buffer.concat([buffer.subarray(offset), block]);
      offset = 0;
    }
  }

  function nextBytes(count) {
    ensureBytes(count);
    const slice = buffer.subarray(offset, offset + count);
    offset += count;
    return slice;
  }

  function nextUint32() {
    const b = nextBytes(4);
    return b.readUInt32BE(0);
  }

  /**
   * [0, 1) aralığında 52-bit hassasiyetli tekdüze (uniform) sayı döndürür.
   */
  function nextFloat01() {
    const b = nextBytes(7);
    const hi20 = ((b[0] << 16) | (b[1] << 8) | b[2]) & 0xfffff; // 20 bit
    const lo32 = b.readUInt32BE(3); // 32 bit
    return (hi20 * 4294967296 + lo32) / TWO_POW_52;
  }

  /**
   * [0, maxExclusive) aralığında modülo sapmasız (rejection sampling) tam sayı döndürür.
   */
  function nextInt(maxExclusive) {
    const bound = Math.floor(Number(maxExclusive));
    if (!Number.isInteger(bound) || bound <= 1) return 0;
    const limit = Math.floor(0x100000000 / bound) * bound;
    while (true) {
      const v = nextUint32();
      if (v < limit) return v % bound;
    }
  }

  /**
   * Fisher-Yates karıştırma (yeni dizi döndürür, giriş dizisini bozmaz).
   */
  function shuffle(items) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = nextInt(i + 1);
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  /**
   * Ağırlıklı liste seçimi ({ weight } içeren öğeler).
   */
  function weightedPick(items) {
    let total = 0;
    for (const item of items) {
      total += Number(item.weight) || 0;
    }
    if (total <= 0) return items[0];
    const roll = nextInt(total);
    let acc = 0;
    for (const item of items) {
      acc += Number(item.weight) || 0;
      if (roll < acc) return item;
    }
    return items[items.length - 1];
  }

  return {
    baseMessage,
    nextBytes,
    nextUint32,
    nextFloat01,
    nextInt,
    shuffle,
    weightedPick,
  };
}

// =========================================================================
// DETERMINİSTİK OYUN SONUÇ TÜRETİCİLERİ (hem motor hem /sans dogrula kullanır)
// =========================================================================

/**
 * Yazı-Tura sonucu türetir: roll ∈ [0, 100); roll < winPct ise oyuncunun seçtiği taraf kazanır.
 */
function deriveCoinFlip({ serverSeed, acct, nonce, choice = 'yazi', winPct = gamesConfig.GAMES.yazitura.WIN_PCT }) {
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'yazitura' });
  const roll = stream.nextFloat01() * 100;
  const won = roll < Number(winPct);
  const normalizedChoice = choice === 'tura' ? 'tura' : 'yazi';
  const landing = won ? normalizedChoice : normalizedChoice === 'yazi' ? 'tura' : 'yazi';
  return {
    roll: Number(roll.toFixed(4)),
    pick: normalizedChoice,
    face: landing,
    win: won,
    choice: normalizedChoice,
    landing,
    won,
  };
}

/**
 * Piyade Slot 3 makara sonucunu ve çarpanını türetir.
 */
function deriveSlotSpin({ serverSeed, acct, nonce, symbols = gamesConfig.GAMES.slot.SYMBOLS }) {
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'slot' });
  const reels = [
    stream.weightedPick(symbols),
    stream.weightedPick(symbols),
    stream.weightedPick(symbols),
  ];

  const ids = reels.map((r) => r.id);
  let matchType = 'none';
  let matchedSymbol = null;
  let multiplier = 0;

  if (ids[0] === ids[1] && ids[1] === ids[2]) {
    matchType = 'triple';
    matchedSymbol = reels[0];
    multiplier = Number(reels[0].tripleMult);
  } else if (ids[0] === ids[1] || ids[0] === ids[2]) {
    matchType = 'pair';
    matchedSymbol = reels[0];
    multiplier = Number(reels[0].pairMult);
  } else if (ids[1] === ids[2]) {
    matchType = 'pair';
    matchedSymbol = reels[1];
    multiplier = Number(reels[1].pairMult);
  }

  return {
    reels: reels.map((r) => ({ id: r.id, emoji: r.emoji, name: r.name })),
    matchType,
    matchedId: matchedSymbol?.id || null,
    multiplier,
  };
}

/**
 * 6 destelik Blackjack ayakkabısını (312 kart) HMAC akışından karıştırarak türetir.
 */
function deriveBlackjackShoe({ serverSeed, acct, nonce, decks = gamesConfig.GAMES.blackjack.DECKS }) {
  const suits = ['♠', '♥', '♦', '♣'];
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const shoe = [];
  for (let d = 0; d < decks; d += 1) {
    for (const s of suits) {
      for (const r of ranks) {
        shoe.push({ r, s });
      }
    }
  }
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'blackjack' });
  return stream.shuffle(shoe);
}

/**
 * Taç Roketi çöküş noktasını türetir:
 * crash = min(MAX_MULT, max(1.00, floor(100 * (1 - HOUSE_EDGE) / (1 - r)) / 100)), r ∈ [0, 1)
 */
function deriveRocketCrash({
  serverSeed,
  acct,
  nonce,
  houseEdgePct = gamesConfig.GAMES.roket.HOUSE_EDGE_PCT,
  maxMult = gamesConfig.GAMES.roket.MAX_MULT,
}) {
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'roket' });
  const r = stream.nextFloat01();
  const houseEdge = Number(houseEdgePct) / 100;
  const denom = Math.max(1e-12, 1 - r);
  const raw = Math.floor((100 * (1 - houseEdge)) / denom) / 100;
  const crashPoint = Math.min(Number(maxMult), Math.max(1.0, raw));
  return {
    r: Number(r.toFixed(10)),
    crashPoint: Number(crashPoint.toFixed(2)),
  };
}

/**
 * Mayın 4x4 (16 kare) ızgarasında M adet mayının yerlerini (0..15) deterministik türetir.
 */
function deriveMinesLayout({
  serverSeed,
  acct,
  nonce,
  gridSize = gamesConfig.GAMES.mayin.GRID_SIZE,
  mineCount = gamesConfig.GAMES.mayin.DEFAULT_MINES,
}) {
  const indices = Array.from({ length: gridSize }, (_, i) => i);
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'mayin' });
  const shuffled = stream.shuffle(indices);
  const mines = shuffled.slice(0, mineCount).sort((a, b) => a - b);
  return { mines, gridSize, mineCount };
}

/**
 * Taç Çarkı bahisli sonucunu türetir:
 * 1) Önce çarpan tanımlı ağırlıkla seçilir.
 * 2) Sonra 48 dilimli sabit yerleşimde o çarpana ait dilimlerden biri aynı HMAC akışıyla eşit olasılıkla seçilir.
 */
function deriveWheelSpin({
  serverSeed,
  acct,
  nonce,
  slices = gamesConfig.GAMES.cark.SLICES,
  layout = gamesConfig.GAMES.cark.LAYOUT,
  layoutVersion = gamesConfig.GAMES.cark.LAYOUT_VERSION,
}) {
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'cark' });
  const picked = stream.weightedPick(slices);
  const pickedMult = Number(picked.mult);
  const matching = (layout || []).filter((s) => Number(s.mult) === pickedMult);
  const chosenSlice = matching.length > 0 ? matching[stream.nextInt(matching.length)] : { index: 0, mult: pickedMult };
  return {
    mult: pickedMult,
    multiplier: pickedMult,
    label: picked.label,
    emoji: picked.emoji,
    sliceIndex: Number(chosenSlice.index),
    sliceCount: Array.isArray(layout) && layout.length > 0 ? layout.length : 48,
    layoutVersion: layoutVersion || 'v1',
  };
}

/**
 * Günlük Bedava Taç Çarkı ödülünü (50-500 Pi) ve 48 dilimli yerleşimdeki indeksini türetir.
 */
function deriveFreeWheelSpin({
  serverSeed,
  acct,
  nonce,
  segments = gamesConfig.GAMES.cark.FREE_SEGMENTS,
  layout = gamesConfig.GAMES.cark.FREE_LAYOUT,
  layoutVersion = gamesConfig.GAMES.cark.FREE_LAYOUT_VERSION,
}) {
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'cark_bedava' });
  const picked = stream.weightedPick(segments);
  const pickedAmt = Number(picked.amount);
  const matching = (layout || []).filter((s) => Number(s.amount) === pickedAmt);
  const chosenSlice = matching.length > 0 ? matching[stream.nextInt(matching.length)] : { index: 0, amount: pickedAmt };
  return {
    amount: pickedAmt,
    sliceIndex: Number(chosenSlice.index),
    sliceCount: Array.isArray(layout) && layout.length > 0 ? layout.length : 48,
    layoutVersion: layoutVersion || 'v1',
  };
}

/**
 * Piyade Kazı Kazan (3×3 ızgara + 1 çarpan alanı) biletini deterministik HMAC akışıyla üretir.
 * - Kazanan bilette TAM 3 aynı sembol yer alır; kalan 6 hücre diğer 7 sembolden eşit olasılıkla
 *   (her biri en çok 2 kez görünecek şekilde, yapay yakın kaçırma ARTIRILMADAN) doldurulur.
 * - Kaybeden bilette 9 hücre 8 sembolden eşit olasılıkla (hiçbir sembol 3 kez görünmeden, en çok 2) doldurulur.
 * - Çarpan (1x/2x/3x/5x) yalnız kazanan bilette uygulanır; Taç (1000x) çarpandan MUAFTIR.
 */
function deriveScratchTicket({
  serverSeed,
  acct,
  nonce,
  price,
  cfg = gamesConfig.GAMES.kazikazan,
}) {
  const numPrice = Number(price);
  const tiers = cfg.TIERS_BY_PRICE?.[numPrice] || cfg.TIERS;
  const scale = Number(cfg.PPM_SCALE || 1_000_000);
  const stream = createFairStream({ serverSeed, acct, nonce, game: 'kazikazan' });

  // 1. Kademe seçimi (1.000.000 ppm ölçeğinde tam olasılık)
  const tierRoll = stream.nextInt(scale);
  let acc = 0;
  let winTier = null;
  for (const t of tiers) {
    acc += Number(t.ppm) || 0;
    if (tierRoll < acc) {
      winTier = t;
      break;
    }
  }

  // 2. Çarpan alanı (1x %62, 2x %25, 3x %10, 5x %3)
  const multPicked = stream.weightedPick(cfg.MULTIPLIERS);
  const multiplier = Number(multPicked.mult);

  // 3. 3×3 ızgara üretimi (yapay yakın kaçırma yok; saf tekdüze reddetme örneklemesi)
  let rawCells = [];
  if (winTier) {
    const others = tiers.filter((t) => t.id !== winTier.id);
    let fillers = null;
    while (!fillers) {
      const counts = new Map();
      const trial = [];
      let valid = true;
      for (let i = 0; i < 6; i += 1) {
        const sym = others[stream.nextInt(others.length)];
        const c = (counts.get(sym.id) || 0) + 1;
        if (c >= 3) {
          valid = false;
          break;
        }
        counts.set(sym.id, c);
        trial.push(sym);
      }
      if (valid) fillers = trial;
    }
    rawCells = stream.shuffle([winTier, winTier, winTier, ...fillers]);
  } else {
    let board = null;
    while (!board) {
      const counts = new Map();
      const trial = [];
      let valid = true;
      for (let i = 0; i < 9; i += 1) {
        const sym = tiers[stream.nextInt(tiers.length)];
        const c = (counts.get(sym.id) || 0) + 1;
        if (c >= 3) {
          valid = false;
          break;
        }
        counts.set(sym.id, c);
        trial.push(sym);
      }
      if (valid) board = trial;
    }
    rawCells = board;
  }

  // 4. Ödeme hesabı: floor(bilet × kademe × çarpan), en çok MAX_PAYOUT (Taç 1000x çarpandan muaf)
  const effectiveMult = winTier ? (winTier.multiplierExempt ? 1 : multiplier) : multiplier;
  const maxPayout = Number(cfg.MAX_PAYOUT || 100_000);
  const payout = winTier ? Math.min(maxPayout, Math.floor(numPrice * Number(winTier.mult) * effectiveMult)) : 0;

  return {
    price: numPrice,
    cells: rawCells.map((s) => ({ id: s.id, emoji: s.emoji, name: s.name })),
    winTierId: winTier ? winTier.id : null,
    winTierMult: winTier ? Number(winTier.mult) : 0,
    multiplierExempt: Boolean(winTier?.multiplierExempt),
    multiplier,
    effectiveMult,
    payout,
  };
}

/**
 * Haftalık Piyango çekilişinde 3 benzersiz kazanan bilet indeksini türetir.
 */
function deriveLotteryWinners({ serverSeed, drawId, totalTickets }) {
  const indices = Array.from({ length: totalTickets }, (_, i) => i);
  const stream = createFairStream({ serverSeed, acct: 'lottery', nonce: drawId, game: 'piyango' });
  const shuffled = stream.shuffle(indices);
  return shuffled.slice(0, Math.min(3, totalTickets));
}

/**
 * Düello %50/%50 kazananını türetir (challenger vs opponent; bakiye/rol/geçmiş ETKİLEMEZ).
 */
function deriveDuelWinner({ serverSeed, duelId, challengerAcct, opponentAcct }) {
  const stream = createFairStream({
    serverSeed,
    acct: `${challengerAcct}_vs_${opponentAcct}`,
    nonce: duelId,
    game: 'duello',
  });
  const roll = stream.nextFloat01();
  const winnerSide = roll < 0.5 ? 'challenger' : 'opponent';
  return {
    roll: Number(roll.toFixed(8)),
    winnerSide,
    winnerAcct: winnerSide === 'challenger' ? challengerAcct : opponentAcct,
  };
}

/**
 * Tamamlanmış bir tur kaydının kriptografik kanıtını bağımsız olarak yeniden hesaplayıp doğrular.
 * /sans dogrula <tur> ve GET /api/economy/games/rounds/:turId/proof tarafından kullanılır.
 */
function verifyRoundProof(round) {
  if (!round || typeof round !== 'object') {
    return { valid: false, reason: 'MISSING_ROUND' };
  }
  if (!round.serverSeed || !round.commitHash) {
    return { valid: false, reason: 'SEED_NOT_REVEALED' };
  }

  const expectedHash = sha256Hex(round.serverSeed);
  if (expectedHash !== round.commitHash) {
    return { valid: false, reason: 'COMMIT_HASH_MISMATCH', expectedHash, recordedHash: round.commitHash };
  }

  const game = String(round.game || '');
  let recomputed = null;
  let outcomeMatch = false;

  if (game === 'yazitura') {
    recomputed = deriveCoinFlip({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
      choice: round.params?.choice || round.params?.pick || 'yazi',
    });
    const hasFace = round.outcome?.face !== undefined || round.outcome?.landing !== undefined;
    const faceOk =
      hasFace &&
      (round.outcome?.face === undefined || recomputed.face === round.outcome.face) &&
      (round.outcome?.landing === undefined || recomputed.face === round.outcome.landing);
    const hasWin = round.outcome?.win !== undefined || round.outcome?.won !== undefined;
    const winOk =
      hasWin &&
      (round.outcome?.win === undefined || recomputed.win === Boolean(round.outcome.win)) &&
      (round.outcome?.won === undefined || recomputed.won === Boolean(round.outcome.won));
    outcomeMatch = faceOk && winOk;
  } else if (game === 'slot') {
    recomputed = deriveSlotSpin({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
    });
    const recIds = recomputed.reels.map((r) => r.id).join(',');
    const origIds = (round.outcome?.reels || []).map((r) => r.id).join(',');
    outcomeMatch = recIds === origIds && recomputed.multiplier === round.outcome?.multiplier;
  } else if (game === 'blackjack') {
    const shoe = deriveBlackjackShoe({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
    });
    const drawnCount = Number(round.outcome?.cardsDrawnCount || 4);
    const prefix = shoe.slice(0, drawnCount).map((c) => `${c.r}${c.s}`);
    recomputed = { drawnPrefix: prefix };
    const origPrefix = round.outcome?.drawnPrefix || [];
    outcomeMatch = prefix.join(',') === origPrefix.join(',');
  } else if (game === 'roket') {
    recomputed = deriveRocketCrash({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
    });
    outcomeMatch = recomputed.crashPoint === Number(round.outcome?.crashPoint);
  } else if (game === 'mayin') {
    recomputed = deriveMinesLayout({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
      mineCount: Number(round.params?.mineCount || 3),
    });
    outcomeMatch = recomputed.mines.join(',') === (round.outcome?.mines || []).join(',');
  } else if (game === 'cark') {
    recomputed = deriveWheelSpin({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
    });
    const sliceOk =
      round.outcome?.sliceIndex === undefined ||
      recomputed.sliceIndex === Number(round.outcome.sliceIndex);
    outcomeMatch = recomputed.mult === Number(round.outcome?.mult ?? round.outcome?.multiplier) && sliceOk;
  } else if (game === 'cark_bedava') {
    recomputed = deriveFreeWheelSpin({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
    });
    const sliceOk =
      round.outcome?.sliceIndex === undefined ||
      recomputed.sliceIndex === Number(round.outcome.sliceIndex);
    outcomeMatch = recomputed.amount === Number(round.outcome?.amount) && sliceOk;
  } else if (game === 'kazikazan') {
    recomputed = deriveScratchTicket({
      serverSeed: round.serverSeed,
      acct: round.acct,
      nonce: round.nonce,
      price: Number(round.params?.price || round.betAmount || 25),
    });
    const recCells = recomputed.cells.map((c) => c.id).join(',');
    const origCells = (round.outcome?.cells || []).map((c) => c.id).join(',');
    outcomeMatch =
      recCells === origCells &&
      recomputed.multiplier === Number(round.outcome?.multiplier) &&
      recomputed.winTierId === (round.outcome?.winTierId ?? null) &&
      recomputed.payout === Number(round.outcome?.payout);
  } else if (game === 'piyango') {
    recomputed = {
      winningIndices: deriveLotteryWinners({
        serverSeed: round.serverSeed,
        drawId: round.nonce,
        totalTickets: Number(round.params?.totalTickets || 0),
      }),
    };
    outcomeMatch = recomputed.winningIndices.join(',') === (round.outcome?.winningIndices || []).join(',');
  } else if (game === 'duello') {
    recomputed = deriveDuelWinner({
      serverSeed: round.serverSeed,
      duelId: round.nonce,
      challengerAcct: round.params?.challengerAcct,
      opponentAcct: round.params?.opponentAcct,
    });
    outcomeMatch = recomputed.winnerAcct === round.outcome?.winnerAcct;
  } else {
    return { valid: false, reason: 'UNKNOWN_GAME' };
  }

  return {
    valid: outcomeMatch,
    hashMatch: true,
    outcomeMatch,
    reason: outcomeMatch ? null : 'OUTCOME_MISMATCH',
    commitHash: expectedHash,
    hmacInput: `${round.acct}:${round.nonce}:${game}`,
    recomputed,
  };
}

module.exports = {
  generateServerSeedCommit,
  sha256Hex,
  generateRoundId,
  createFairStream,
  deriveCoinFlip,
  deriveSlotSpin,
  deriveBlackjackShoe,
  deriveRocketCrash,
  deriveMinesLayout,
  deriveWheelSpin,
  deriveFreeWheelSpin,
  deriveScratchTicket,
  deriveLotteryWinners,
  deriveDuelWinner,
  verifyRoundProof,
};
