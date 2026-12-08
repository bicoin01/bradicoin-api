// middleware/apiAuth.js
const DeveloperApp = require('../models/DeveloperApp');

// cache em memória simples pra rate limit (troque por Redis em prod)
const hits = new Map();

module.exports = async function apiAuth(req, res, next) {
  try {
    const auth = req.headers.authorization || '';
    const key  = auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    if (!key) return res.status(401).json({ error: 'API key ausente (Authorization: Bearer pk_live_...)' });

    const app = await DeveloperApp.findOne({ apiKey: key, status: 'active' });
    if (!app) return res.status(401).json({ error: 'API key inválida ou revogada' });

    // rate limit por app (req/min)
    const now   = Date.now();
    const slot  = Math.floor(now / 60000);
    const mapKey = `${app._id}:${slot}`;
    const count = (hits.get(mapKey) || 0) + 1;
    hits.set(mapKey, count);
    if (count > app.rateLimit) {
      res.setHeader('Retry-After', 60 - Math.floor((now % 60000) / 1000));
      return res.status(429).json({ error: 'rate limit excedido', limit: app.rateLimit });
    }

    // limpa slots velhos
    if (hits.size > 5000) for (const k of hits.keys()) if (!k.endsWith(`:${slot}`)) hits.delete(k);

    app.lastUsedAt = new Date();
    app.save().catch(() => {});

    req.developerApp = app;
    next();
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
