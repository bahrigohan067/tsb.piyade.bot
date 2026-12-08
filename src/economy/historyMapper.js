/**
 * Pi_COİN Hareket Geçmişi Kararlı Tür ve Kategori Eşleyici (src/economy/historyMapper.js)
 *
 * Defterdeki dahili noktalı tür adlarını (market.buy, faucet.daily, game.bet vb.)
 * API ve site banka arayüzü için kararlı alt-çizgili tür kodlarına ve 5 sabit kategoriye çevirir.
 * Dahili ham tür adları API dışına ASLA sızdırılmaz.
 */

const GAME_ID_TO_HISTORY_TYPE = Object.freeze({
  yazitura: 'game_coinflip',
  slot: 'game_slot',
  blackjack: 'game_blackjack',
  roket: 'game_rocket',
  mayin: 'game_mines',
  cark: 'game_wheel',
  cark_bedava: 'game_wheel_free',
  piyango: 'game_lottery',
  kazikazan: 'game_scratch',
  duello: 'game_duel',
});

/**
 * Tek bir defter satırını hedef hesap açısından kararlı tür kodu ve kategoriye çevirir.
 * @param {object} entry Defter satırı ({ type, from, to, amount, meta })
 * @param {string} targetAcct Sorgulanan hesap kimliği ('d:...' veya 'g:...')
 * @param {bigint} signedAmount İşaretli tutar (+gelen / -giden)
 */
function mapLedgerEntryToHistoryMeta(entry, targetAcct, signedAmount = 0n) {
  const rawType = String(entry?.type || '').trim();
  const meta = entry?.meta && typeof entry.meta === 'object' ? entry.meta : {};
  const gameKey = String(meta.game || '').trim().toLowerCase();

  let type = 'other';
  let category = 'odul';
  let refKind = 'none';
  let refRaw = null;

  if (rawType === 'faucet.start') {
    type = 'start_balance';
    category = 'odul';
  } else if (rawType === 'faucet.daily') {
    type = 'daily';
    category = 'odul';
  } else if (rawType === 'faucet.help') {
    type = 'help';
    category = 'odul';
  } else if (rawType === 'faucet.wheel') {
    type = 'game_wheel_free';
    category = 'odul';
    refKind = 'round';
    refRaw = meta.roundId || 'cark_bedava';
  } else if (rawType === 'transfer' || rawType.startsWith('transfer.')) {
    const isIncoming = entry.to === targetAcct;
    type = isIncoming ? 'transfer_in' : 'transfer_out';
    category = 'transfer';
    refKind = 'transfer';
    refRaw = isIncoming ? entry.from : entry.to;
  } else if (rawType === 'fee.transfer') {
    type = 'transfer_fee';
    category = 'ucret';
  } else if (rawType === 'market.buy') {
    type = 'market_buy';
    category = 'borsa';
    refKind = 'asset';
    refRaw = meta.asset || null;
  } else if (rawType === 'market.sell' || rawType === 'market.realized') {
    type = 'market_sell';
    category = 'borsa';
    refKind = 'asset';
    refRaw = meta.asset || null;
  } else if (rawType === 'fee.market' || rawType.startsWith('fee.market.')) {
    type = 'market_fee';
    category = 'ucret';
    refKind = 'asset';
    refRaw = meta.asset || null;
  } else if (rawType === 'tax.market' || rawType.startsWith('tax.')) {
    type = 'market_tax';
    category = 'ucret';
    refKind = 'asset';
    refRaw = meta.asset || null;
  } else if (rawType === 'dividend') {
    type = 'dividend';
    category = 'borsa';
    refKind = 'asset';
    refRaw = meta.asset || null;
  } else if (
    rawType === 'game.bet' ||
    rawType === 'game.win' ||
    rawType === 'game.refund' ||
    rawType === 'game.settle' ||
    rawType === 'game.burn'
  ) {
    type = GAME_ID_TO_HISTORY_TYPE[gameKey] || 'game_other';
    category = type === 'game_wheel_free' ? 'odul' : 'oyun';
    if (type === 'game_duel') {
      refKind = 'duel';
      refRaw = meta.roundId || null;
    } else {
      refKind = 'round';
      refRaw = meta.roundId || meta.game || null;
    }
  } else if (rawType === 'fee.lottery') {
    type = 'game_lottery';
    category = 'ucret';
    refKind = 'round';
    refRaw = meta.roundId || null;
  } else if (rawType === 'fee.duel') {
    type = 'game_duel';
    category = 'ucret';
    refKind = 'duel';
    refRaw = meta.roundId || null;
  } else if (rawType === 'admin.adjust') {
    type = 'admin_adjust';
    category = signedAmount >= 0n ? 'odul' : 'ucret';
    refKind = 'none';
  } else if (rawType === 'admin.break.reset') {
    type = 'admin_break_reset';
    category = 'odul';
  } else if (rawType === 'account.delete.burn') {
    type = 'account_delete';
    category = 'ucret';
  } else if (rawType.startsWith('fee.')) {
    type = rawType.replace(/\./g, '_');
    category = 'ucret';
  } else if (rawType) {
    type = rawType.replace(/\./g, '_');
    category = signedAmount >= 0n ? 'odul' : 'ucret';
  }

  return { type, category, refKind, refRaw };
}

module.exports = {
  GAME_ID_TO_HISTORY_TYPE,
  mapLedgerEntryToHistoryMeta,
};
