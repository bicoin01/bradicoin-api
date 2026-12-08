// controllers/developerController.js
const crypto      = require('crypto');
const DeveloperApp = require('../models/DeveloperApp');
const Payment      = require('../models/Payment');

// POST /api/v1/apps — registra app e devolve chaves (secret só 1x)
exports.registerApp = async (req, res) => {
  try {
    const { name, email, webhookUrl } = req.body;
    if (!name || name.trim().length < 3)
      return res.status(400).json({ error: 'name obrigatório (min 3 chars)' });
    if (email && !/^\S+@\S+\.\S+$/.test(email))
      return res.status(400).json({ error: 'email inválido' });

    const { apiKey, apiSecret, apiSecretHash } = DeveloperApp.generateKeys();

    const app = await DeveloperApp.create({
      name: name.trim(),
      email: email?.toLowerCase(),
      webhookUrl,
      apiKey,
      apiSecretHash
    });

    res.status(201).json({
      appId:    app._id,
      name:     app.name,
      email:    app.email,
      apiKey:   app.apiKey,
      apiSecret,                 // ⚠️ só devolve aqui
      createdAt:app.createdAt
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// GET /api/v1/apps?email=...
exports.listApps = async (req, res) => {
  try {
    const filter = {};
    if (req.query.email) filter.email = req.query.email.toLowerCase();
    const apps = await DeveloperApp.find(filter)
      .select('-apiSecretHash')
      .sort({ createdAt: -1 })
      .limit(100);
    res.json(apps);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// POST /api/v1/apps/:id/rotate — gira secret
exports.rotateSecret = async (req, res) => {
  try {
    const apiSecret = 'sk_live_' + crypto.randomBytes(32).toString('hex');
    const apiSecretHash = crypto.createHash('sha256').update(apiSecret).digest('hex');
    const app = await DeveloperApp.findByIdAndUpdate(
      req.params.id,
      { apiSecretHash },
      { new: true }
    );
    if (!app) return res.status(404).json({ error: 'app não encontrado' });
    res.json({ apiSecret });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// DELETE /api/v1/apps/:id — revoga
exports.revokeApp = async (req, res) => {
  try {
    await DeveloperApp.findByIdAndUpdate(req.params.id, { status: 'revoked' });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// POST /api/v1/payments — cria cobrança (rota que o SDK chama)
exports.createPayment = async (req, res) => {
  try {
    const { amount, toAddress, callbackUrl, orderId, currency } = req.body;
    if (!amount || amount <= 0) return res.status(400).json({ error: 'amount inválido' });
    if (!toAddress)             return res.status(400).json({ error: 'toAddress obrigatório' });

    const paymentId = 'pay_' + crypto.randomBytes(12).toString('hex');

    const payment = await Payment.create({
      paymentId,
      appId:       req.developerApp._id,
      amount,
      currency:    currency || 'BRD',
      toAddress,
      callbackUrl: callbackUrl || req.developerApp.webhookUrl,
      orderId,
      status:      'pending',
      expiresAt:   new Date(Date.now() + 30 * 60 * 1000)
    });

    res.status(201).json({
      id:         payment.paymentId,
      amount:     payment.amount,
      currency:   payment.currency,
      toAddress:  payment.toAddress,
      status:     payment.status,
      expiresAt:  payment.expiresAt,
      createdAt:  payment.createdAt
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// GET /api/v1/payments/:id
exports.getPayment = async (req, res) => {
  try {
    const p = await Payment.findOne({
      paymentId: req.params.id,
      appId:     req.developerApp._id
    });
    if (!p) return res.status(404).json({ error: 'payment não encontrado' });
    res.json({
      id: p.paymentId, amount: p.amount, currency: p.currency,
      status: p.status, txHash: p.txHash,
      confirmations: p.confirmations, createdAt: p.createdAt,
      confirmedAt: p.confirmedAt
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
