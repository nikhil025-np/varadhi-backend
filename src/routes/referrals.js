const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');

const REFERRAL_REWARD = 50; // ₹50 per successful referral

// ── GET /referrals/validate/:code ─────────────────────────────────────────
// Check if a referral code is valid before signup
router.get('/validate/:code', async (req, res) => {
  const { data } = await supabase
    .from('member_profiles')
    .select('user_id, first_name, referral_code')
    .eq('referral_code', req.params.code.toUpperCase())
    .single();

  if (!data) return res.status(404).json({ valid: false, error: 'Referral code not found' });
  res.json({ valid: true, referrer_name: data.first_name });
});

// ── GET /referrals/:userId ────────────────────────────────────────────────
// Get all referrals made by a user + total rewards earned
router.get('/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('referrals')
    .select('*, users!referred_id(email, full_name)')
    .eq('referrer_id', req.params.userId)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });

  const totalRewarded = (data || [])
    .filter(r => r.rewarded)
    .reduce((s, r) => s + r.reward_amount, 0);

  const pendingRewards = (data || [])
    .filter(r => !r.rewarded)
    .reduce((s, r) => s + r.reward_amount, 0);

  res.json({
    referrals: data,
    total_rewarded: totalRewarded,
    pending_rewards: pendingRewards,
    count: (data || []).length,
  });
});

// ── POST /referrals/reward ────────────────────────────────────────────────
// Mark a referral as rewarded (call after referred user completes first ride)
router.post('/reward', async (req, res) => {
  const { referred_user_id } = req.body;
  if (!referred_user_id) return res.status(400).json({ error: 'referred_user_id is required' });

  const { data: referral } = await supabase
    .from('referrals')
    .select('*')
    .eq('referred_id', referred_user_id)
    .eq('rewarded', false)
    .single();

  if (!referral) return res.status(404).json({ error: 'No pending referral found for this user' });

  // Mark rewarded
  await supabase
    .from('referrals')
    .update({ rewarded: true, rewarded_at: new Date().toISOString() })
    .eq('id', referral.id);

  // Credit referrer's ledger (as a bonus, not a ride earning)
  await supabase.from('ledger_entries').insert({
    pro_id: referral.referrer_id,  // referrals can be from members too — adapt if needed
    type: 'bonus',
    amount: REFERRAL_REWARD,
    direction: 'credit',
    description: `Referral reward — friend joined with code ${referral.referral_code}`,
  });

  res.json({
    message: `Referral reward of ₹${REFERRAL_REWARD} credited`,
    referral_id: referral.id,
    referrer_id: referral.referrer_id,
  });
});

module.exports = router;
