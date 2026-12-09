/**
 * Pi_COİN 90 Günlük Çekirdek Simülasyon ve Çökme Toparlama Kanıtı (scripts/eco-simulate-core.js)
 *
 * - 200 sahte hesap, 90 simüle gün (deterministik sahte saat)
 * - Günlük ödüller, transferler (ücret/limit/bekleme/çift sınırı), yardım paketleri,
 *   isteğe bağlı kayıp limitleri ve hesap silme işlemleri
 * - Rastgele çökme noktalarında (defter yazıldı, anlık görüntü diske yazılmadı!) bellek
 *   sıfırlanıp yeni bir depo örneği açılarak durumun eksiksiz toparlandığı kanıtlanır
 * - Her günün sonunda tüm değişmezler ve eco:verify doğrulanır
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const economyConfig = require('../config/economy.config');
const { createEconomyService } = require('../src/economy');
const { verifyEconomyDir } = require('./eco-verify');

/**
 * Tekrarlanabilir deterministik sözde rastgele sayı üreteci (Mulberry32).
 */
function createSeededRng(seed = 20261207) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function runCoreSimulation({
  accountCount = 200,
  days = 90,
  seed = 20261207,
  verbose = true,
} = {}) {
  const rng = createSeededRng(seed);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-eco-sim-'));

  let fakeNow = Date.UTC(2026, 0, 1, 9, 0, 0); // 1 Ocak 2026 12:00 Europe/Istanbul
  const nowFn = () => fakeNow;

  // Sahte kayıtlı üye veritabanı ve sunucu önbelleği (ilk kayıttan >24 sa geçmiş + bazıları yeni)
  const registrations = new Map();
  const membersCache = new Map();
  const accounts = [];

  for (let i = 1; i <= accountCount; i += 1) {
    const isGoogle = i % 5 === 0;
    const id = isGoogle ? `m_sim_${String(i).padStart(4, '0')}` : `100000000000000${String(i).padStart(4, '0')}`;
    const acct = isGoogle ? `g:${id}` : `d:${id}`;
    const regAt = i <= 180 ? fakeNow - 72 * 3600 * 1000 : fakeNow - 2 * 3600 * 1000; // 20 yeni üye
    accounts.push({ acct, isGoogle, id, deleted: false });

    if (!isGoogle) {
      registrations.set(id, { discordId: id, displayName: `SimUser${i}`, approvedAt: regAt });
      membersCache.set(id, {
        id,
        displayName: `SimUser${i}`,
        joinedTimestamp: regAt,
        roles: {
          cache: new Map([['1559604702143062016', { id: '1559604702143062016' }]]),
        },
      });
    }
  }

  const mockGuild = {
    members: {
      cache: membersCache,
      fetch: async (uid) => membersCache.get(String(uid)) || null,
    },
    channels: { cache: new Map() },
  };

  const mockDb = {
    getRegistrationByDiscordId: (uid) => registrations.get(String(uid)) || null,
    getAllSiteApplications: () => [],
  };

  const mockRootCfg = {
    ROLES: {
      REGISTERED_CHECK: '1559604702143062016',
      SUSPENDED: '1563922256525000895',
      BANNED: '1563926973707853884',
    },
    isRegisteredMember: (m) => Boolean(m?.roles?.cache?.has('1559604702143062016')),
  };

  let service = createEconomyService({
    dataDir: tempDir,
    nowFn,
    db: mockDb,
    rootCfg: mockRootCfg,
  });
  service.init();

  let dailyClaims = 0;
  let transfersOk = 0;
  let helpClaims = 0;
  let deletesDone = 0;
  let crashRecoveries = 0;
  let dailyFaucetTotal = 0n;
  let feeTotal = 0n;
  let idemSeq = 0;

  try {
    for (let dayIdx = 0; dayIdx < days; dayIdx += 1) {
      // Her gün başı (saat 12:00 TR)
      fakeNow = Date.UTC(2026, 0, 1, 9, 0, 0) + dayIdx * 24 * 3600 * 1000;

      const activeList = accounts.filter((a) => !a.deleted);

      // 1. Günlük ödül alımları (~%65 katılım -> seri ve kaçırma senaryoları doğal oluşur)
      for (const acc of activeList) {
        if (rng() < 0.65) {
          idemSeq += 1;
          const res = await service.claimDaily({
            acct: acc.acct,
            guild: mockGuild,
            idempotencyKey: `sim_daily_${idemSeq}`,
          });
          if (res.ok) {
            dailyClaims += 1;
            dailyFaucetTotal += BigInt(res.amount);
          }
        }
      }

      // 2. Transferler (günde ~45 deneme, bekleme süreleri dahil)
      for (let t = 0; t < 45; t += 1) {
        fakeNow += 90 * 1000; // 90 sn ilerlet (60 sn bekleme test edilsin)
        const a = activeList[Math.floor(rng() * activeList.length)];
        const b = activeList[Math.floor(rng() * activeList.length)];
        if (!a || !b || a.acct === b.acct) continue;
        const amt = 10 + Math.floor(rng() * 1400);
        idemSeq += 1;
        const res = await service.transfer({
          fromAcct: a.acct,
          toAcct: b.acct,
          amount: amt,
          guild: mockGuild,
          idempotencyKey: `sim_tr_${idemSeq}`,
        });
        if (res.ok) {
          transfersOk += 1;
          feeTotal += BigInt(res.fee);
        }
      }

      // 3. Bazı hesaplarda isteğe bağlı kayıp limiti ve düşük bakiye yardım paketi akışı
      if (dayIdx % 10 === 0 && activeList.length > 5) {
        const sample = activeList[dayIdx % activeList.length];
        await service.updateSettings({
          acct: sample.acct,
          limit: 2000 + (dayIdx % 3) * 1000,
          guild: mockGuild,
          idempotencyKey: `sim_lim_${dayIdx}`,
        });
        // Bir düşük bakiyeli hesabı transferle <200 Pi seviyesine indirerek yardım paketini gerçekten tetikle
        const lowAcc = activeList[Math.min(2, activeList.length - 1)];
        const receiver = activeList[Math.min(3, activeList.length - 1)];
        if (lowAcc && receiver && lowAcc.acct !== receiver.acct) {
          const curBal = service.store.getAccount(lowAcc.acct)?.balance || 0n;
          if (curBal > 250n && curBal <= 4900n) {
            const sendAmt = ((curBal - 100n) * 100n) / 105n;
            if (sendAmt >= 10n) {
              fakeNow += 65 * 1000;
              idemSeq += 1;
              const drain = await service.transfer({
                fromAcct: lowAcc.acct,
                toAcct: receiver.acct,
                amount: sendAmt,
                guild: mockGuild,
                idempotencyKey: `sim_drain_${idemSeq}`,
              });
              if (drain.ok) {
                transfersOk += 1;
                feeTotal += BigInt(drain.fee);
              }
            }
          }
          const helpRes = await service.claimHelpPackage({
            acct: lowAcc.acct,
            guild: mockGuild,
            idempotencyKey: `sim_help_${dayIdx}`,
          });
          if (helpRes.ok) {
            helpClaims += 1;
            dailyFaucetTotal += BigInt(helpRes.amount);
          }
        }
      }

      // 4. Rastgele hesap silme (her 15 günde 1 hesap)
      if (dayIdx > 0 && dayIdx % 15 === 0 && activeList.length > 10) {
        const victim = activeList[activeList.length - 1];
        const delRes = await service.setAccountStatus({
          acct: victim.acct,
          status: 'deleted',
          actorId: 'sim:lifecycle',
          reason: 'SIM_DELETE',
          guild: mockGuild,
          idempotencyKey: `sim_del_${dayIdx}`,
        });
        if (delRes.ok) {
          victim.deleted = true;
          deletesDone += 1;
        }
      }

      // 5. Çökme noktası simülasyonu (her 12 günde bir: anlık görüntü yazılmadan süreç "çöker"!)
      if (dayIdx % 12 === 5) {
        // Önceki durumu bellekte snapshot'a yazmadan ekstra birkaç işlem daha yap
        const cAcc = activeList[0];
        if (cAcc) {
          idemSeq += 1;
          const extra = await service.claimDaily({
            acct: cAcc.acct,
            guild: mockGuild,
            idempotencyKey: `sim_crash_pre_${idemSeq}`,
          });
          if (extra.ok) {
            dailyClaims += 1;
            dailyFaucetTotal += BigInt(extra.amount);
          }
        }
        const expectedLastSeq = service.store.lastSeq;
        const expectedNetSupply = service.store.getSystemBalances().netSupply;
        const expectedTreasury = service.store.getSystemBalances().treasury;

        // ÇÖKME: snapshot() ÇAĞIRMADAN servisi yok et ve diskten taze başlat!
        service = createEconomyService({
          dataDir: tempDir,
          nowFn,
          db: mockDb,
          rootCfg: mockRootCfg,
        });
        const boot = service.init();
        const recoveredSys = service.store.getSystemBalances();

        if (
          !boot.ok ||
          recoveredSys.lastSeq !== expectedLastSeq ||
          recoveredSys.netSupply !== expectedNetSupply ||
          recoveredSys.treasury !== expectedTreasury
        ) {
          throw new Error(
            `Çökme toparlama uyuşmazlığı (gün ${dayIdx + 1}): beklenen seq=${expectedLastSeq}/arz=${expectedNetSupply}, bulunan seq=${recoveredSys.lastSeq}/arz=${recoveredSys.netSupply}`
          );
        }
        crashRecoveries += 1;
      } else {
        // Normal günde anlık görüntü kaydet
        service.store.snapshot(true);
      }

      // 6. Her günün sonunda 3 değişmezi doğrula!
      const inv = service.store.verifyInvariants();
      if (!inv.ok) {
        throw new Error(`Gün ${dayIdx + 1} değişmez ihlali: ${inv.reason}`);
      }
    }

    // Kapanışta anlık görüntüyü boşalt ve tam eco:verify çalıştır
    service.store.snapshot(true);
    const verifyReport = verifyEconomyDir(tempDir);
    if (!verifyReport.ok) {
      throw new Error(`Final eco:verify başarısız: ${verifyReport.errors.join(', ')}`);
    }

    const summary = {
      ok: true,
      accounts: accountCount,
      daysSimulated: days,
      dailyClaims,
      transfersOk,
      helpClaims,
      deletesDone,
      crashRecoveries,
      lastSeq: verifyReport.lastSeq,
      totalSupply: verifyReport.netSupply,
      totalMint: verifyReport.totalMint,
      totalBurn: verifyReport.totalBurn,
      treasury: verifyReport.treasury,
      dailyAndHelpFaucetFlow: dailyFaucetTotal.toString(),
      transferFeeFlow: feeTotal.toString(),
    };

    if (verbose) {
      console.log('=========================================');
      console.log('🧪 Pi_COİN Çekirdek Simülasyonu (90 Gün, 200 Hesap): ✅ BAŞARILI');
      console.log(`• Defter satır sayısı   : ${summary.lastSeq}`);
      console.log(`• Günlük ödül / Transfer: ${summary.dailyClaims} / ${summary.transfersOk} (Yardım: ${summary.helpClaims})`);
      console.log(`• Silinen hesap         : ${summary.deletesDone}`);
      console.log(`• Çökme toparlama kanıtı: ${summary.crashRecoveries} / ${summary.crashRecoveries} eksiksiz`);
      console.log(`• Toplam net arz        : ${summary.totalSupply} Pi (Mint: ${summary.totalMint} | Burn: ${summary.totalBurn})`);
      console.log(`• Merkez Kasası (ücret) : ${summary.treasury} Pi (Transfer ücreti akışı: ${summary.transferFeeFlow} Pi)`);
      console.log(`• Günlük/Yardım faucet  : ${summary.dailyAndHelpFaucetFlow} Pi`);
      console.log(`• eco:verify sonucu     : ✅ 0 hata, tüm değişmezler 90/90 gün doğrulandı`);
      console.log('=========================================');
    }

    return summary;
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
}

if (require.main === module) {
  runCoreSimulation()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[SİMÜLASYON HATASI]:', err.message);
      process.exit(1);
    });
}

module.exports = {
  runCoreSimulation,
};
