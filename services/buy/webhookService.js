// services/webhookService.js
const crypto = require('crypto');

async function deliverWebhook(url, appSecret, payload) {
  if (!url) return { ok: false, reason: 'no-url' };

  const body = JSON.stringify(payload);
  const sig  = crypto.createHmac('sha256', appSecret).update(body).digest('hex');

  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bradicoin-Signature': sig,
        'X-Bradicoin-Event': payload.event || 'payment.updated',
        'User-Agent': 'Bradicoin-Webhook/1.0'
      },
      body,
      signal: AbortSignal.timeout(10000)
    });
    return { ok: r.ok, status: r.status };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

module.exports = { deliverWebhook };
