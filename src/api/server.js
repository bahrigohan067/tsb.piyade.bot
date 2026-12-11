const express = require('express');
const cors = require('cors');
const config = require('../../config');
const integrationsConfig = require('../../config/integrations.config');
const { apiKeyAuth, enforceActorPolicy } = require('./middleware/auth');
const { createRateLimiter } = require('./middleware/rateLimiter');
const { shopierService: defaultShopierService } = require('../integrations/shopier');
const { createShopierWebhookRouter } = require('../integrations/shopier/webhook');

// Rotalar
const memberRoutes = require('./routes/member');
const registerRoutes = require('./routes/register');
const adminRoutes = require('./routes/admin');
const feedbackRoutes = require('./routes/feedback');
const gamesRoutes = require('./routes/games');
const robloxRoutes = require('./routes/roblox');
const statsRoutes = require('./routes/stats');
const directoryRoutes = require('./routes/directory');
const capabilitiesRoutes = require('./routes/capabilities');
const siteApplicationsRoutes = require('./routes/siteApplications');
const economyRoutes = require('./routes/economy');

function createApp(clientOrGetter, options = {}) {
  const app = express();
  const resolveClient = typeof clientOrGetter === 'function' ? clientOrGetter : () => clientOrGetter;
  const activeShopierService = options.shopierService || defaultShopierService;
  const activeShopierConfig = options.shopierConfig || integrationsConfig.SHOPIER;

  // Shopier Webhook Rotası: /api DIŞINDA, Bearer API_SECRET istemez,
  // global express.json() ve global /api rate limiter'dan ÖNCE bağlanır (ham gövde HMAC-SHA256 şart).
  const shopierWebhookRouter = createShopierWebhookRouter({
    serviceGetter: () => activeShopierService,
    config: activeShopierConfig,
  });
  app.use(activeShopierConfig.WEBHOOK_PATH || '/webhooks/shopier', shopierWebhookRouter);
  app.shopierWebhookRouter = shopierWebhookRouter;

  // Temel Middleware'ler
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  // Discord Client ve Guild Enjeksiyonu
  app.use((req, res, next) => {
    const activeClient = resolveClient();
    req.client = activeClient;
    req.guild =
      activeClient?.guilds?.cache?.get(config.GUILD_ID) ||
      activeClient?.guilds?.cache?.first() ||
      null;
    next();
  });

  // Global Rate Limiter (Aktör türü + kimliği + varsa işlem yapan hesap başına 1 dakikada max 120 istek)
  app.use(
    createRateLimiter({
      windowMs: 60 * 1000,
      max: 120,
      keyGenerator: (req) => {
        const actorType = String(req.headers['x-actor-type'] || 'discord').trim().toLowerCase();
        const actorId = String(req.headers['x-actor-id'] || '').trim();
        const actingAcct = String(req.headers['x-acting-account'] || '').trim();
        if (actorId && actingAcct) return `${actorType}:${actorId}:${actingAcct}`;
        return actorId ? `${actorType}:${actorId}` : req.ip || 'anonymous';
      },
    })
  );

  // Healthcheck (Railway veya dış izleme servisleri için şifresiz uç nokta)
  app.get('/api/health', (req, res) => {
    const activeClient = resolveClient();
    return res.json({
      status: 'ok',
      botReady: Boolean(activeClient?.isReady?.()),
      botTag: activeClient?.user ? activeClient.user.tag : null,
      uptime: Math.floor(process.uptime()),
      timestamp: Date.now(),
    });
  });

  // Güvenlik Katmanı: Tüm /api uçları Bearer API_SECRET + X-Actor-Type politikası uygular
  app.use('/api', apiKeyAuth, enforceActorPolicy);

  // API Rotaları
  app.use('/api/member', memberRoutes);
  app.use('/api/register', registerRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/feedback', feedbackRoutes);
  app.use('/api/games', gamesRoutes);
  app.use('/api/roblox', robloxRoutes);
  app.use('/api/stats', statsRoutes);
  app.use('/api/directory', directoryRoutes);
  app.use('/api/capabilities', capabilitiesRoutes);
  app.use('/api/site-applications', siteApplicationsRoutes);
  app.use('/api/economy', economyRoutes);

  // 404 Yakalayıcı (Tüm eşleşmeyen /api rotaları için)
  app.use('/api', (req, res) => {
    return res.status(404).json({ error: 'Endpoint bulunamadı.', code: 'NOT_FOUND' });
  });

  // Global Hata Yakalayıcı
  app.use((err, req, res, next) => {
    console.error('[API SUNUCU HATASI]:', err?.message || 'Bilinmeyen hata');
    return res.status(500).json({
      error: `Sunucu içi hata: ${err.message}`,
      code: 'INTERNAL_ERROR',
    });
  });

  return app;
}

/**
 * REST API Sunucusunu Başlatır
 */
function startApiServer(client) {
  const app = createApp(client);
  const port = config.PORT || 3000;

  const server = app.listen(port, () => {
    console.log(`=========================================`);
    console.log(`🚀 REST API Sunucusu Aktif! Port: ${port}`);
    console.log(`🔒 Güvenlik: Bearer API_SECRET doğrulaması devrede`);
    console.log(`=========================================`);
  });

  server.on('error', (err) => {
    console.error('[API SUNUCU BAŞLATMA HATASI]:', err.message);
  });

  return server;
}

module.exports = {
  createApp,
  startApiServer,
};
