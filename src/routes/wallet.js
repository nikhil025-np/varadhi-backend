const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const supabase = require('../config/supabase');

// Razorpay is optional — only loaded if keys are set
let razorpay = null;
if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET &&
    !process.env.RAZORPAY_KEY_ID.startsWith('rzp_live_YOUR')) {
  const Razorpay = require('razorpay');
  razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

// V-MINUTES pack pricing
const PACKS = {
  starter:    { v_minutes: 60,  amount: 240,  label: 'Starter — 60 min' },
  popular:    { v_minutes: 150, amount: 550,  label: 'Popular — 150 min' },
  commuter:   { v_minutes: 300, amount: 1000, label: 'Commuter — 300 min' },
  unlimited:  { v_minutes: 600, amount: 1800, label: 'Unlimited — 600 min' },
};

// ── GET /wallet/:userId ───────────────────────────────────────────────────
router.get('/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('wallets')
    .select('*')
    .eq('user_id', req.params.userId)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Wallet not found' });
  res.json(data);
});

// ── GET /wallet/:userId/transactions ──────────────────────────────────────
router.get('/:userId/transactions', async (req, res) => {
  const { limit = 30 } = req.query;
  const { data, error } = await supabase
    .from('wallet_transactions')
    .select('*')
    .eq('user_id', req.params.userId)
    .order('created_at', { ascending: false })
    .limit(parseInt(limit));

  if (error) return res.status(500).json({ error: error.message });
  res.json(data || []);
});

// ── GET /wallet/packs ─────────────────────────────────────────────────────
router.get('/meta/packs', (req, res) => {
  res.json(PACKS);
});

// ── POST /wallet/create-order ─────────────────────────────────────────────
// Creates a Razorpay order for V-MINUTES top-up
router.post('/create-order', async (req, res) => {
  const { userId, pack } = req.body;
  if (!userId || !pack) return res.status(400).json({ error: 'userId and pack are required' });

  const packInfo = PACKS[pack];
  if (!packInfo) return res.status(400).json({ error: `Invalid pack. Choose: ${Object.keys(PACKS).join(', ')}` });

  // Mock mode — no Razorpay keys yet
  if (!razorpay) {
    const mockOrderId = `mock_order_${Date.now()}`;
    return res.json({
      success: true,
      orderId: mockOrderId,
      amount: packInfo.amount,
      v_minutes: packInfo.v_minutes,
      currency: 'INR',
      mock: true,
      note: 'Razorpay keys not set. Set RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET in .env to go live.',
    });
  }

  try {
    const order = await razorpay.orders.create({
      amount: packInfo.amount * 100, // paise
      currency: 'INR',
      receipt: `varadhi_${userId}_${Date.now()}`,
      notes: { userId, pack, v_minutes: packInfo.v_minutes },
    });

    res.json({
      success: true,
      orderId: order.id,
      amount: packInfo.amount,
      v_minutes: packInfo.v_minutes,
      currency: 'INR',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /wallet/verify-payment ───────────────────────────────────────────
// Verifies Razorpay signature and credits V-MINUTES to wallet
router.post('/verify-payment', async (req, res) => {
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    userId,
    pack,
  } = req.body;

  if (!userId || !pack) return res.status(400).json({ error: 'userId and pack are required' });

  const packInfo = PACKS[pack];
  if (!packInfo) return res.status(400).json({ error: 'Invalid pack' });

  // Mock mode — skip signature check
  if (!razorpay || razorpay_order_id?.startsWith('mock_')) {
    return await creditWallet(res, userId, packInfo, razorpay_order_id, razorpay_payment_id || 'mock_pay');
  }

  // Verify Razorpay signature
  const generated = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (generated !== razorpay_signature) {
    return res.status(400).json({ error: 'Invalid payment signature — possible tampering detected' });
  }

  return await creditWallet(res, userId, packInfo, razorpay_order_id, razorpay_payment_id);
});

// ── POST /wallet/credit (admin/internal) ─────────────────────────────────
// Manually credit V-MINUTES (welcome bonus, referral rewards, etc.)
router.post('/credit', async (req, res) => {
  const { userId, v_minutes, reason } = req.body;
  if (!userId || !v_minutes) return res.status(400).json({ error: 'userId and v_minutes are required' });

  const { error } = await supabase.rpc('credit_v_minutes', {
    p_user_id: userId,
    p_minutes: parseFloat(v_minutes),
  });

  if (error) return res.status(500).json({ error: error.message });

  await supabase.from('wallet_transactions').insert({
    user_id: userId,
    type: 'bonus',
    v_minutes: parseFloat(v_minutes),
    amount: 0,
    description: reason || 'Manual credit',
    status: 'completed',
  });

  res.json({ success: true, credited_minutes: v_minutes });
});

// ── internal helper ───────────────────────────────────────────────────────
async function creditWallet(res, userId, packInfo, orderId, paymentId) {
  // Idempotency — don't credit same payment twice
  const { data: existing } = await supabase
    .from('wallet_transactions')
    .select('id')
    .eq('razorpay_order_id', orderId)
    .single();

  if (existing) {
    return res.status(409).json({ error: 'Payment already processed', idempotent: true });
  }

  // Credit V-MINUTES
  const { error: rpcErr } = await supabase.rpc('credit_v_minutes', {
    p_user_id: userId,
    p_minutes: packInfo.v_minutes,
  });

  if (rpcErr) return res.status(500).json({ error: rpcErr.message });

  // Record transaction
  await supabase.from('wallet_transactions').insert({
    user_id: userId,
    type: 'topup',
    v_minutes: packInfo.v_minutes,
    amount: packInfo.amount,
    description: `Top-up: ${packInfo.label}`,
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
    status: 'completed',
  });

  res.json({
    success: true,
    v_minutes_credited: packInfo.v_minutes,
    amount_paid: packInfo.amount,
  });
}

module.exports = router;
