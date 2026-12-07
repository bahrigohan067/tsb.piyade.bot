/**
 * Pi_COİN Borsa Canlı Akış Merkezi — Server-Sent Events (src/economy/market/sseHub.js)
 *
 * - Yalnızca site-service aktörü için GET /api/economy/stream ucunu besler.
 * - Kesintisiz artan olay kimlikleri + 500 olaylık halka tampon (Last-Event-ID ile kaldığı yerden devam).
 * - 15 saniyede bir heartbeat (: heartbeat\n\n).
 * - Sıkıştırma ve ara tamponlama kapalı (Cache-Control: no-cache, no-transform; X-Accel-Buffering: no).
 * - Olay türleri: tick, candle, news, event, halt, resume, fill (acct etiketli), wallet (acct etiketli), mood.
 * - Motorun gizli durumu (rejim, temel değer, planlı olay) ASLA yayınlanmaz.
 */

const marketConfig = require('../../../config/market.config');

class MarketSseHub {
  constructor({ config = marketConfig } = {}) {
    this.config = config;
    this.nextEventId = 1;
    this.buffer = []; // [{ id, event, data, ts }]
    this.clients = new Set(); // Set<{ res, heartbeatTimer }>
  }

  /**
   * Yeni bir SSE olayı kaydeder ve bağlı tüm site-service istemcilerine anında iletir.
   */
  publish(eventName, data) {
    const id = this.nextEventId;
    this.nextEventId += 1;

    const record = {
      id,
      event: String(eventName || 'message'),
      data,
      ts: Date.now(),
    };

    const maxBuf = this.config.SSE?.BUFFER_MAX_EVENTS || 500;
    this.buffer.push(record);
    if (this.buffer.length > maxBuf) {
      this.buffer.splice(0, this.buffer.length - maxBuf);
    }

    if (this.clients.size > 0) {
      const frame = this._formatFrame(record);
      for (const client of [...this.clients]) {
        try {
          client.res.write(frame);
        } catch {
          this._removeClient(client);
        }
      }
    }

    return record;
  }

  _formatFrame(record) {
    return `id: ${record.id}\nevent: ${record.event}\ndata: ${JSON.stringify(record.data)}\n\n`;
  }

  /**
   * Yeni bir HTTP yanıt nesnesini SSE akışına bağlar; Last-Event-ID varsa kaçırılan olayları sırayla gönderir.
   */
  attachClient(req, res, { initialSnapshot = null } = {}) {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    const rawLastId = req.headers?.['last-event-id'] || req.query?.lastEventId || '';
    const lastId = /^\d+$/.test(String(rawLastId).trim()) ? Number(String(rawLastId).trim()) : null;

    // Yeniden bağlanan istemciye kaçırdığı olayları sırayla yeniden oynat
    if (lastId !== null) {
      const missed = this.buffer.filter((ev) => ev.id > lastId);
      for (const ev of missed) {
        res.write(this._formatFrame(ev));
      }
    } else if (initialSnapshot) {
      res.write(`event: snapshot\ndata: ${JSON.stringify(initialSnapshot)}\n\n`);
    }

    const heartbeatMs = this.config.SSE?.HEARTBEAT_MS || 15_000;
    const client = {
      res,
      heartbeatTimer: setInterval(() => {
        try {
          res.write(': heartbeat\n\n');
        } catch {
          this._removeClient(client);
        }
      }, heartbeatMs),
    };
    if (typeof client.heartbeatTimer.unref === 'function') {
      client.heartbeatTimer.unref();
    }

    this.clients.add(client);

    const onClose = () => this._removeClient(client);
    req.on('close', onClose);
    res.on('close', onClose);

    return client;
  }

  _removeClient(client) {
    if (!client) return;
    if (client.heartbeatTimer) {
      clearInterval(client.heartbeatTimer);
      client.heartbeatTimer = null;
    }
    this.clients.delete(client);
  }

  getClientCount() {
    return this.clients.size;
  }

  /**
   * Kapanışta tüm bağlantıları ve heartbeat zamanlayıcılarını temizler.
   */
  shutdown() {
    for (const client of [...this.clients]) {
      this._removeClient(client);
      try {
        client.res.end();
      } catch {}
    }
    this.clients.clear();
  }
}

module.exports = {
  MarketSseHub,
};
