const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');

// ── POST /pros/profile ────────────────────────────────────────────────────
// Register/update Pro (driver) profile — subscription is FREE
router.post('/profile', async (req, res) => {
  const {
    user_id,
    first_name,
    last_name,
    phone,
    vehicle_type,     // 'bike' | 'scooty'
    vehicle_number,
    licence_number,
    route_from,
    route_to,
    upi_id,
  } = req.body;

  if (!user_id || !first_name || !phone || !vehicle_type) {
    return res.status(400).json({ error: 'user_id, first_name, phone, and vehicle_type are required' });
  }
  if (!['bike', 'scooty'].includes(vehicle_type)) {
    return res.status(400).json({ error: 'vehicle_type must be bike or scooty' });
  }

  // Verify user is a Pro
  const { data: user } = await supabase
    .from('users')
    .select('role')
    .eq('id', user_id)
    .single();

  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.role !== 'pro') return res.status(403).json({ error: 'User is not a Pro' });

  const { data: existing } = await supabase
    .from('pro_profiles')
    .select('id')
    .eq('user_id', user_id)
    .single();

  const profileData = {
    user_id,
    first_name,
    last_name: last_name || null,
    phone,
    vehicle_type,
    vehicle_number: vehicle_number || null,
    licence_number: licence_number || null,
    route_from: route_from || null,
    route_to: route_to || null,
    upi_id: upi_id || null,
  };

  let result;
  if (existing) {
    result = await supabase
      .from('pro_profiles')
      .update(profileData)
      .eq('user_id', user_id)
      .select()
      .single();
  } else {
    result = await supabase
      .from('pro_profiles')
      .insert(profileData)
      .select()
      .single();
  }

  if (result.error) return res.status(500).json({ error: result.error.message });

  await supabase
    .from('users')
    .update({ phone, full_name: `${first_name} ${last_name || ''}`.trim() })
    .eq('id', user_id);

  res.status(existing ? 200 : 201).json({
    message: existing ? 'Profile updated' : 'Pro registered successfully',
    profile: result.data,
    subscription: { plan: 'pro', amount: 0, note: 'Pro subscription is FREE forever' },
  });
});

// ── GET /pros/profile/:userId ─────────────────────────────────────────────
router.get('/profile/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('pro_profiles')
    .select('*')
    .eq('user_id', req.params.userId)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Pro profile not found' });
  res.json(data);
});

// ── PATCH /pros/availability ──────────────────────────────────────────────
// Toggle Pro online/offline
router.patch('/availability', async (req, res) => {
  const { user_id, is_available } = req.body;
  if (!user_id || typeof is_available !== 'boolean') {
    return res.status(400).json({ error: 'user_id and is_available (boolean) are required' });
  }

  const { data, error } = await supabase
    .from('pro_profiles')
    .update({ is_available })
    .eq('user_id', user_id)
    .select('user_id, is_available')
    .single();

  if (error) return res.status(500).json({ error: error.message });
  res.json({ message: is_available ? 'You are now online' : 'You are now offline', ...data });
});

// ── GET /pros/earnings/:userId ────────────────────────────────────────────
// Summary of earnings for a Pro
router.get('/earnings/:userId', async (req, res) => {
  const { data, error } = await supabase
    .from('ledger_entries')
    .select('*')
    .eq('pro_id', req.params.userId)
    .order('created_at', { ascending: false });

  if (error) return res.status(500).json({ error: error.message });

  const unsettled = data
    .filter(e => !e.settled && e.direction === 'credit')
    .reduce((sum, e) => sum + e.amount, 0);

  const totalEarned = data
    .filter(e => e.type === 'earning')
    .reduce((sum, e) => sum + e.amount, 0);

  const totalDeductions = data
    .filter(e => e.type === 'deduction')
    .reduce((sum, e) => sum + e.amount, 0);

  res.json({
    total_earned: totalEarned,
    total_deductions: totalDeductions,
    unsettled_balance: unsettled,
    entries: data,
  });
});

// ── GET /pros/rides/:userId ───────────────────────────────────────────────
router.get('/rides/:userId', async (req, res) => {
  const { status, limit = 20 } = req.query;
  let query = supabase
    .from('rides')
    .select('*')
    .eq('pro_id', req.params.userId)
    .order('created_at', { ascending: false })
    .limit(parseInt(limit));

  if (status) query = query.eq('status', status);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ── GET /pros/available ───────────────────────────────────────────────────
// List all online Pros (used by matching logic)
router.get('/available', async (req, res) => {
  const { vehicle_type } = req.query;
  let query = supabase
    .from('pro_profiles')
    .select('*, users(email, corporate_domain)')
    .eq('is_available', true)
    .eq('is_active', true);

  if (vehicle_type) query = query.eq('vehicle_type', vehicle_type);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

module.exports = router;
