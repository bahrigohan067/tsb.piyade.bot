/**
 * Pi_COİN Kurgusal Borsa Modülü Giriş Noktası (src/economy/market/index.js)
 */

const marketConfig = require('../../../config/market.config');
const assets = require('./assets');
const math = require('./math');
const rng = require('./rng');
const newsLibrary = require('./newsLibrary');
const news = require('./news');
const { CandleStore } = require('./candles');
const { MarketEngine } = require('./engine');
const { MarketSseHub } = require('./sseHub');
const { MarketService } = require('./marketService');

const marketService = new MarketService();

function createMarketService(opts = {}) {
  return new MarketService(opts);
}

module.exports = {
  marketService,
  createMarketService,
  MarketService,
  MarketEngine,
  MarketSseHub,
  CandleStore,
  marketConfig,
  assets,
  math,
  rng,
  newsLibrary,
  news,
};
