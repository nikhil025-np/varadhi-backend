const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');

// ── GET /ledger/:proId ────────────────────────────────────────────────────
// Full ledger history for a Pro
router.get('/:proId', async (req, res) => {
  const { settled, limit = 50 } = req.query;
  let query = supabase
    .from('ledger_entries')
    .select('*')
    .eq('pro_id', req.params.proId)
    .order('created_at', { ascending: false })
    .limit(parseInt(limit));

  if (settled !== undefined) query = query.eq('settled', settled === 'true');

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });

  const balance = data
    .filter(e => !e.settled)
    .reduce((sum, e) => e.direction === 'credit' ? sum + e.amount : sum - e.amount, 0);

  res.json({ balance_unsettled: balance, entries: data });
});

// ── GET /ledger/:proId/summary ────────────────────────────────────────────
router.get('/:proId/summary', async (req, res) => {
  const { data, error } = await supabase
    .from('ledger_entries')
    .select('type, direction, amount, settled')
    .eq('pro_id', req.params.proId);

  if (error) return res.status(500).json({ error: error.message });

  const totalEarned     = data.filter(e => e.type === 'earning').reduce((s, e) => s + e.amount, 0);
  const totalDeductions = data.filter(e => e.type === 'deduction').reduce((s, e) => s + e.amount, 0);
  const totalSettled    = data.filter(e => e.settled && e.type === 'settlement').reduce((s, e) => s + e.amount, 0);
  const pendingBalance  = data.filter(e => !e.settled && e.direction === 'credit').reduce((s, e) => s + e.amount, 0)
                        - data.filter(e => !e.settled && e.direction === 'debit').reduce((s, e) => s + e.amount, 0);

  res.json({ total_earned: totalEarned, total_deductions: totalDeductions, total_settled: totalSettled, pending_balance: pendingBalance });
});

// ── POST /ledger/settle ───────────────────────────────────────────────────
// Mark unsettled credits as settled (run every Friday via cron or manually)
router.post('/settle', async (req, res) => {
  const { pro_id, settlement_ref } = req.body;
  if (!pro_id) return res.status(400).json({ error: 'pro_id is required' });

  // Fetch all unsettled credits
  const { data: unsettled } = await supabase
    .from('ledger_entries')
    .select('*')
    .eq('pro_id', pro_id)
    .eq('settled', false)
    .eq('direction', 'credit');

  // Fetch all unsettled debits
  const { data: debits } = await supabase
    .from('ledger_entries')
    .select('*')
    .eq('pro_id', pro_id)
    .eq('settled', false)
    .eq('direction', 'debit');

  const grossAmount = (unsettled || []).reduce((s, e) => s + e.amount, 0);
  const deductAmount = (debits || []).reduce((s, e) => s + e.amount, 0);
  const netAmount = grossAmount - deductAmount;

  if (netAmount <= 0) {
    return res.status(400).json({ error: 'No pending balance to settle', gross: grossAmount, deductions: deductAmount });
  }

  // Mark all as settled
  const allIds = [...(unsettled || []), ...(debits || [])].map(e => e.id);
  await supabase
    .from('ledger_entries')
    .update({ settled: true, settlement_ref: settlement_ref || null })
    .in('id', allIds);

  // Insert a settlement record
  await supabase.from('ledger_entries').insert({
    pro_id,
    type: 'settlement',
    amount: netAmount,
    direction: 'credit',
    description: `Weekly UPI settlement — ₹${netAmount}`,
    settled: true,
    settlement_ref: settlement_ref || null,
  });

  res.json({
    message: 'Settlement processed',
    gross_amount: grossAmount,
    deductions: deductAmount,
    net_payout: netAmount,
    settlement_ref,
  });
});

// ── GET /ledger/cancellations/:userId ────────────────────────────────────
router.get('/cancellations/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('cancellations')
    .select('*, rides(pickup_location, drop_location, vehicle_type)')
    .eq('user_id', req.params.userId)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

module.exports = router;
