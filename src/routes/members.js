const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { v4: uuidv4 } = require('uuid');

// ── helpers ─────────────────────────────────────────────────────────────────

function generateReferralCode(name) {
  const base = name.replace(/\s+/g, '').toUpperCase().slice(0, 6);
  const suffix = Math.floor(10 + Math.random() * 90);
  return `${base}${suffix}`;
}

// ── POST /members/profile ─────────────────────────────────────────────────
// Create or update member profile after OTP verification
router.post('/profile', async (req, res) => {
  const {
    user_id,
    first_name,
    last_name,
    phone,
    plan,             // 'free' | 'premium'
    home_location,
    work_location,
    referred_by,      // referral code used at signup
  } = req.body;

  if (!user_id || !first_name) {
    return res.status(400).json({ error: 'user_id and first_name are required' });
  }

  // Verify user exists and is a member
  const { data: user } = await supabase
    .from('users')
    .select('role, email')
    .eq('id', user_id)
    .single();

  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.role !== 'member') return res.status(403).json({ error: 'User is not a member' });

  // Check for existing profile
  const { data: existing } = await supabase
    .from('member_profiles')
    .select('id, referral_code')
    .eq('user_id', user_id)
    .single();

  const referralCode = existing?.referral_code || generateReferralCode(first_name);
  const chosenPlan = ['free', 'premium'].includes(plan) ? plan : 'free';

  const profileData = {
    user_id,
    first_name,
    last_name: last_name || null,
    phone: phone || null,
    plan: chosenPlan,
    home_location: home_location || null,
    work_location: work_location || null,
    referral_code: referralCode,
    referred_by: referred_by || null,
  };

  let result;
  if (existing) {
    result = await supabase
      .from('member_profiles')
      .update(profileData)
      .eq('user_id', user_id)
      .select()
      .single();
  } else {
    result = await supabase
      .from('member_profiles')
      .insert(profileData)
      .select()
      .single();

    // Process referral reward if a code was provided
    if (referred_by) {
      await processReferral(user_id, referred_by);
    }
  }

  if (result.error) return res.status(500).json({ error: result.error.message });

  // Also update phone in users table
  if (phone) {
    await supabase.from('users').update({ phone, full_name: `${first_name} ${last_name || ''}`.trim() }).eq('id', user_id);
  }

  res.status(existing ? 200 : 201).json(result.data);
});

// ── GET /members/profile/:userId ──────────────────────────────────────────
router.get('/profile/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('member_profiles')
    .select('*')
    .eq('user_id', req.params.userId)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Member profile not found' });
  res.json(data);
});

// ── POST /members/subscribe ───────────────────────────────────────────────
// Activate Premium Club (₹99/month). In production, tie to Razorpay webhook.
router.post('/subscribe', async (req, res) => {
  const { user_id, payment_method, payment_ref } = req.body;
  if (!user_id) return res.status(400).json({ error: 'user_id is required' });

  const startsAt = new Date();
  const expiresAt = new Date(startsAt);
  expiresAt.setMonth(expiresAt.getMonth() + 1);

  const { data: sub, error: subErr } = await supabase
    .from('subscriptions')
    .insert({
      user_id,
      plan: 'premium',
      amount: 99,
      payment_method: payment_method || 'upi',
      payment_ref: payment_ref || null,
      status: 'active',
      starts_at: startsAt.toISOString(),
      expires_at: expiresAt.toISOString(),
    })
    .select()
    .single();

  if (subErr) return res.status(500).json({ error: subErr.message });

  // Update member profile plan
  await supabase
    .from('member_profiles')
    .update({ plan: 'premium', plan_expires_at: expiresAt.toISOString() })
    .eq('user_id', user_id);

  res.status(201).json({
    message: 'Premium Club activated',
    subscription: sub,
    expires_at: expiresAt.toISOString(),
  });
});

// ── GET /members/subscription/:userId ────────────────────────────────────
router.get('/subscription/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('subscriptions')
    .select('*')
    .eq('user_id', req.params.userId)
    .eq('status', 'active')
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (error || !data) return res.status(404).json({ active: false });
  res.json({ active: true, subscription: data });
});

// ── GET /members/rides/:userId ────────────────────────────────────────────
router.get('/rides/:userId', async (req, res) => {
  const { status, limit = 20 } = req.query;
  let query = supabase
    .from('rides')
    .select('*')
    .eq('member_id', req.params.userId)
    .order('created_at', { ascending: false })
    .limit(parseInt(limit));

  if (status) query = query.eq('status', status);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ── internal helper ───────────────────────────────────────────────────────
async function processReferral(newUserId, referralCode) {
  // Find who owns this referral code
  const { data: referrer } = await supabase
    .from('member_profiles')
    .select('user_id')
    .eq('referral_code', referralCode)
    .single();

  if (!referrer) return;

  await supabase.from('referrals').insert({
    referrer_id: referrer.user_id,
    referred_id: newUserId,
    referral_code: referralCode,
    reward_amount: 50,
    rewarded: false,
  });
}

module.exports = router;
