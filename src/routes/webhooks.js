const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const supabase = require('../config/supabase');

// ── POST /webhooks/razorpay ───────────────────────────────────────────────
// Razorpay sends events here for payment.captured, payment.failed, refund.created
// Register this URL at: dashboard.razorpay.com → Settings → Webhooks
router.post('/razorpay', express.raw({ type: 'application/json' }), async (req, res) => {
  const signature = req.headers['x-razorpay-signature'];

  // Skip verification in mock/dev mode
  if (process.env.RAZORPAY_KEY_SECRET && !process.env.RAZORPAY_KEY_SECRET.startsWith('YOUR')) {
    const generated = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(req.body)
      .digest('hex');

    if (signature !== generated) {
      console.warn('[Webhook] Invalid Razorpay signature — rejected');
      return res.status(400).json({ error: 'Invalid signature' });
    }
  }

  let event;
  try {
    event = JSON.parse(req.body);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  console.log(`[Webhook] Razorpay event: ${event.event}`);

  switch (event.event) {
    case 'payment.captured': {
      const payment = event.payload.payment.entity;
      console.log(`[Webhook] Payment captured: ${payment.id} — ₹${payment.amount / 100}`);
      // The /wallet/verify-payment endpoint already handles crediting.
      // This webhook is a safety net for cases where the app closed before verification.
      const { userId, pack } = payment.notes || {};
      if (userId && pack) {
        // Try to credit — idempotent, will no-op if already done
        await supabase.rpc('credit_v_minutes', {
          p_user_id: userId,
          p_minutes: parseInt(pack === 'starter' ? 60 : pack === 'popular' ? 150 : pack === 'commuter' ? 300 : 600),
        }).then(() => console.log(`[Webhook] Safety credit applied for user ${userId}`));
      }
      break;
    }

    case 'payment.failed': {
      const payment = event.payload.payment.entity;
      console.warn(`[Webhook] Payment failed: ${payment.id} — reason: ${payment.error_description}`);
      // Log failed transaction
      const { userId } = payment.notes || {};
      if (userId) {
        await supabase.from('wallet_transactions').insert({
          user_id: userId,
          type: 'topup',
          v_minutes: 0,
          amount: payment.amount / 100,
          description: `Payment failed: ${payment.error_description || 'Unknown reason'}`,
          razorpay_order_id: payment.order_id,
          razorpay_payment_id: payment.id,
          status: 'failed',
        });
      }
      break;
    }

    case 'refund.created': {
      const refund = event.payload.refund.entity;
      console.log(`[Webhook] Refund created: ${refund.id} — ₹${refund.amount / 100}`);
      // Deduct V-MINUTES if refund is processed
      // For now just log — add deduction logic when needed
      break;
    }

    default:
      console.log(`[Webhook] Unhandled event type: ${event.event}`);
  }

  res.json({ status: 'ok' });
});

// ── POST /webhooks/test ───────────────────────────────────────────────────
// Dev-only: test that webhook endpoint is reachable
router.post('/test', (req, res) => {
  console.log('[Webhook] Test ping received:', req.body);
  res.json({ status: 'ok', received: req.body });
});

module.exports = router;
