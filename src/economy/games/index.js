/**
 * Pi_COİN 8 Şans Oyunu Giriş Noktası (src/economy/games/index.js)
 */

const { GamesService, gamesService, createGamesService, computeNextLotteryDrawMs } = require('./gamesService');
const provablyFair = require('./provablyFair');
const rules = require('./rules');

module.exports = {
  GamesService,
  gamesService,
  createGamesService,
  computeNextLotteryDrawMs,
  ...provablyFair,
  ...rules,
};
