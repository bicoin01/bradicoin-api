// models/DeveloperApp.js
const mongoose = require('mongoose');
const crypto = require('crypto');

const DeveloperAppSchema = new mongoose.Schema({
  name:         { type: String, required: true, trim: true },
  email:        { type: String, trim: true, lowercase: true },
  webhookUrl:   { type: String, trim: true },
  apiKey:       { type: String, unique: true, index: true },
  apiSecretHash:{ type: String },
  status:       { type: String, enum: ['active','revoked'], default: 'active' },
  rateLimit:    { type: Number, default: 60 },     // req/min
  lastUsedAt:   { type: Date },
  createdAt:    { type: Date, default: Date.now }
});

// gera pk_live_/sk_live_ automaticamente antes de salvar
DeveloperAppSchema.statics.generateKeys = function () {
  const apiKey    = 'pk_live_' + crypto.randomBytes(24).toString('hex');
  const apiSecret = 'sk_live_' + crypto.randomBytes(32).toString('hex');
  const apiSecretHash = crypto.createHash('sha256').update(apiSecret).digest('hex');
  return { apiKey, apiSecret, apiSecretHash };
};

module.exports = mongoose.model('DeveloperApp', DeveloperAppSchema);
