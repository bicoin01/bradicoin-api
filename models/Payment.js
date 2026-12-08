// models/Payment.js
const mongoose = require('mongoose');

const PaymentSchema = new mongoose.Schema({
  paymentId:   { type: String, unique: true, index: true },
  appId:       { type: mongoose.Schema.Types.ObjectId, ref: 'DeveloperApp', index: true },
  amount:      { type: Number, required: true },
  currency:    { type: String, default: 'BRD' },
  toAddress:   { type: String, required: true },
  fromAddress: { type: String },
  orderId:     { type: String },
  callbackUrl: { type: String },
  status:      { type: String, enum: ['pending','confirmed','expired','failed'], default: 'pending' },
  txHash:      { type: String },
  confirmations: { type: Number, default: 0 },
  expiresAt:   { type: Date },
  createdAt:   { type: Date, default: Date.now },
  confirmedAt: { type: Date }
});

PaymentSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('Payment', PaymentSchema);
