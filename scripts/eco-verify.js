/**
 * Pi_COİN Defter Doğrulama Betiği (scripts/eco-verify.js — npm run eco:verify)
 *
 * Tüm aylık defter dosyalarını (ledger-YYYY-MM.jsonl) en baştan okuyup bakiyeleri
 * yeniden üretir, accounts.json anlık görüntüsüyle karşılaştırır ve 3 temel değişmezi doğrular:
 * (a) Negatif bakiye yok
 * (b) Σ(tüm hesaplar + kasa + yakılan) = Σ(mint)
 * (c) Defter sıra numarası (seq) kesintisiz +1 artar
 *
 * Çıktı tamamen kimliksizdir (kullanıcı kimliği veya kişisel veri basmaz).
 */

const economyConfig = require('../config/economy.config');
const { EconomyFileStore } = require('../src/economy/store/fileStore');

function verifyEconomyDir(dataDir = economyConfig.resolveEconomyDataDir()) {
  const store = new EconomyFileStore({ dataDir });
  const boot = store.init();
  const replay = store.replay({ compareWithSnapshot: true });
  const inv = store.verifyInvariants();

  const ok = Boolean(boot.ok && replay.ok && inv.ok);
  const report = {
    ok,
    checkedAt: replay.checkedAt,
    entriesChecked: replay.entriesChecked,
    lastSeq: replay.lastSeq,
    accountCount: replay.accountCount,
    totalMint: replay.totalMint,
    totalBurn: replay.totalBurn,
    netSupply: replay.netSupply,
    treasury: replay.treasury,
    snapshotMismatches: replay.snapshotMismatches,
    writeLocked: store.writeLocked,
    errors: [
      ...(boot.writeLockReason ? [`BOOT_LOCK:${boot.writeLockReason}`] : []),
      ...(!inv.ok && inv.reason ? [inv.reason] : []),
      ...(replay.errors || []),
    ],
  };

  if (ok && !store.writeLocked) {
    store.lastVerifyResult = {
      ok: report.ok,
      checkedAt: report.checkedAt,
      entriesChecked: report.entriesChecked,
      lastSeq: report.lastSeq,
      netSupply: report.netSupply,
      treasury: report.treasury,
      errors: [],
    };
    store.markDirty();
    store.snapshot(true);
  }

  return report;
}

if (require.main === module) {
  const customDir = process.argv[2] || economyConfig.resolveEconomyDataDir();
  const report = verifyEconomyDir(customDir);

  console.log('=========================================');
  console.log(`Pi_COİN Defter Doğrulama (eco:verify): ${report.ok ? '✅ BAŞARILI' : '❌ TUTARSIZLIK'}`);
  console.log(`• Kontrol edilen satır : ${report.entriesChecked} (son seq: #${report.lastSeq})`);
  console.log(`• Hesap sayısı         : ${report.accountCount}`);
  console.log(`• Toplam arz (net)     : ${report.netSupply} Pi (Mint: ${report.totalMint} | Burn: ${report.totalBurn})`);
  console.log(`• Merkez Kasası        : ${report.treasury} Pi`);
  console.log(`• Anlık görüntü farkı  : ${report.snapshotMismatches}`);
  if (report.errors.length > 0) {
    console.log(`• Hatalar (${report.errors.length})        : ${report.errors.join(' | ')}`);
  }
  console.log('=========================================');

  process.exit(report.ok ? 0 : 1);
}

module.exports = {
  verifyEconomyDir,
};
