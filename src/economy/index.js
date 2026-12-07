/**
 * Pi_COİN Ekonomi Modülü Giriş Noktası (src/economy/index.js)
 *
 * Tekil (singleton) ekonomi servis örneği ile testler/simülasyon için fabrika fonksiyonunu sunar.
 */

const economyConfig = require('../../config/economy.config');
const money = require('./money');
const time = require('./time');
const facts = require('./facts');
const pnl = require('./pnl');
const responsible = require('./responsible');
const { EconomyFileStore } = require('./store/fileStore');
const {
  EconomyService,
  formatDiscordAcct,
  formatGoogleAcct,
  parseAcct,
  isStaffMember,
  isStrictEconomyDeveloper,
} = require('./economyService');

const economyService = new EconomyService();

function createEconomyService(opts = {}) {
  return new EconomyService(opts);
}

module.exports = {
  economyService,
  createEconomyService,
  EconomyService,
  EconomyFileStore,
  economyConfig,
  money,
  time,
  facts,
  pnl,
  responsible,
  formatDiscordAcct,
  formatGoogleAcct,
  parseAcct,
  isStaffMember,
  isStrictEconomyDeveloper,
};
