const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');

// Fare config (INR)
const FARE = {
  bike:   { flat: 30, surge: 50 },
  scooty: { flat: 35, surge_multiplier: 1.5 },
};

// Guest plan: max 1 ride/day
const GUEST_DAILY_LIMIT = 1;

// ── helpers ─────────────────────────────────────────────────────────────────

async function getMemberPlan(memberId) {
  const { data } = await supabase
    .from('member_profiles')
    .select('plan, plan_expires_at, rides_today, last_ride_date')
    .eq('user_id', memberId)
    .single();
  return data;
}

async function findAvailablePro(vehicleType, corporateDomain) {
  // Prefer a Pro from the same corporate domain (Zero Strangers policy)
  const { data } = await supabase
    .from('pro_profiles')
    .select('user_id, vehicle_type, users!inner(corporate_domain)')
    .eq('is_available', true)
    .eq('is_active', true)
    .eq('vehicle_type', vehicleType)
    .eq('users.corporate_domain', corporateDomain)
    .limit(1)
    .single();

  if (data) return data.user_id;

  // Fallback: any available Pro with matching vehicle
  const { data: fallback } = await supabase
    .from('pro_profiles')
    .select('user_id')
    .eq('is_available', true)
    .eq('is_active', true)
    .eq('vehicle_type', vehicleType)
    .limit(1)
    .single();

  return fallback?.user_id || null;
}

function calculateFare(vehicleType, fareType) {
  if (vehicleType === 'bike') {
    return fareType === 'surge' ? FARE.bike.surge : FARE.bike.flat;
  }
  return fareType === 'surge'
    ? Math.round(FARE.scooty.flat * FARE.scooty.surge_multiplier)
    : FARE.scooty.flat;
}

// ── POST /rides/book ──────────────────────────────────────────────────────
router.post('/book', async (req, res) => {
  const { member_id, pickup_location, drop_location, vehicle_type } = req.body;

  if (!member_id || !pickup_location || !drop_location || !vehicle_type) {
    return res.status(400).json({ error: 'member_id, pickup_location, drop_location, vehicle_type are required' });
  }
  if (!['bike', 'scooty'].includes(vehicle_type)) {
    return res.status(400).json({ error: 'vehicle_type must be bike or scooty' });
  }

  const profile = await getMemberPlan(member_id);
  if (!profile) return res.status(404).json({ error: 'Member profile not found' });

  // Enforce guest daily ride limit
  const today = new Date().toISOString().slice(0, 10);
  if (profile.plan === 'free') {
    const sameDay = profile.last_ride_date === today;
    if (sameDay && profile.rides_today >= GUEST_DAILY_LIMIT) {
      return res.status(403).json({
        error: 'Guest plan allows 1 ride/day. Upgrade to Premium Club for unlimited rides.',
        upgrade_required: true,
      });
    }
  }

  // Determine fare type
  const isPremium = profile.plan === 'premium';
  const fareType = isPremium ? 'flat' : 'surge';
  const fareAmount = calculateFare(vehicle_type, fareType);

  // Find a Pro
  const { data: memberUser } = await supabase
    .from('users')
    .select('corporate_domain')
    .eq('id', member_id)
    .single();

  const proId = await findAvailablePro(vehicle_type, memberUser?.corporate_domain);
  const status = proId ? 'matched' : 'requested';

  const { data: ride, error } = await supabase
    .from('rides')
    .insert({
      member_id,
      pro_id: proId,
      pickup_location,
      drop_location,
      vehicle_type,
      fare_type: fareType,
      fare_amount: fareAmount,
      status,
      matched_at: proId ? new Date().toISOString() : null,
    })
    .select()
    .single();

  if (error) return res.status(500).json({ error: error.message });

  // Update today's ride count for the member
  const newCount = profile.last_ride_date === today ? (profile.rides_today + 1) : 1;
  await supabase
    .from('member_profiles')
    .update({ rides_today: newCount, last_ride_date: today })
    .eq('user_id', member_id);

  // Mark Pro as busy if matched
  if (proId) {
    await supabase
      .from('pro_profiles')
      .update({ is_available: false })
      .eq('user_id', proId);
  }

  res.status(201).json({ ride, matched: !!proId });
});

// ── POST /rides/:rideId/start ─────────────────────────────────────────────
router.post('/:rideId/start', async (req, res) => {
  const { pro_id } = req.body;
  const { rideId } = req.params;

  const { data, error } = await supabase
    .from('rides')
    .update({ status: 'started', started_at: new Date().toISOString() })
    .eq('id', rideId)
    .eq('pro_id', pro_id)
    .eq('status', 'matched')
    .select()
    .single();

  if (error || !data) return res.status(400).json({ error: 'Cannot start ride — check ride ID or status' });
  res.json(data);
});

// ── POST /rides/:rideId/complete ──────────────────────────────────────────
router.post('/:rideId/complete', async (req, res) => {
  const { pro_id } = req.body;
  const { rideId } = req.params;

  const { data: ride, error } = await supabase
    .from('rides')
    .update({ status: 'completed', completed_at: new Date().toISOString() })
    .eq('id', rideId)
    .eq('pro_id', pro_id)
    .eq('status', 'started')
    .select()
    .single();

  if (error || !ride) return res.status(400).json({ error: 'Cannot complete ride' });

  // Credit Pro's ledger (100% fare — zero commission)
  await supabase.from('ledger_entries').insert({
    pro_id,
    ride_id: rideId,
    type: 'earning',
    amount: ride.fare_amount,
    direction: 'credit',
    description: `Fare for ride ${rideId}`,
  });

  // Increment Pro total rides
  await supabase.rpc('increment_pro_rides', { p_user_id: pro_id });

  // Make Pro available again
  await supabase
    .from('pro_profiles')
    .update({ is_available: true })
    .eq('user_id', pro_id);

  res.json({ message: 'Ride completed', ride });
});

// ── POST /rides/:rideId/cancel ────────────────────────────────────────────
router.post('/:rideId/cancel', async (req, res) => {
  const { cancelled_by, user_id, cancel_reason } = req.body;
  const { rideId } = req.params;

  if (!['member', 'pro'].includes(cancelled_by)) {
    return res.status(400).json({ error: 'cancelled_by must be member or pro' });
  }

  const { data: ride } = await supabase
    .from('rides')
    .select('*')
    .eq('id', rideId)
    .single();

  if (!ride) return res.status(404).json({ error: 'Ride not found' });
  if (['completed', 'cancelled'].includes(ride.status)) {
    return res.status(400).json({ error: 'Ride already ended' });
  }

  const now = new Date();
  const cancelledAt = now.toISOString();

  // Calculate penalty
  const minutesToPickup = ride.matched_at
    ? Math.floor((now - new Date(ride.matched_at)) / 60000)
    : null;

  let penaltyPct = 0;
  if (cancelled_by === 'member' && minutesToPickup !== null) {
    penaltyPct = minutesToPickup >= 60 ? 100 : 50;
  } else if (cancelled_by === 'pro') {
    penaltyPct = 25;
  }
  const penaltyAmount = ride.fare_amount
    ? Math.round((penaltyPct / 100) * ride.fare_amount)
    : 0;

  // Update ride
  await supabase
    .from('rides')
    .update({
      status: 'cancelled',
      cancelled_at: cancelledAt,
      cancelled_by,
      cancel_reason: cancel_reason || null,
    })
    .eq('id', rideId);

  // Record cancellation
  const { data: cancellation } = await supabase
    .from('cancellations')
    .insert({
      ride_id: rideId,
      cancelled_by,
      user_id,
      time_to_ride_mins: minutesToPickup,
      penalty_pct: penaltyPct,
      penalty_amount: penaltyAmount,
      applied: penaltyAmount > 0,
    })
    .select()
    .single();

  // Deduct from Pro's ledger if Pro cancelled
  if (cancelled_by === 'pro' && penaltyAmount > 0) {
    await supabase.from('ledger_entries').insert({
      pro_id: ride.pro_id,
      ride_id: rideId,
      type: 'deduction',
      amount: penaltyAmount,
      direction: 'debit',
      description: `Cancellation penalty (${penaltyPct}%) for ride ${rideId}`,
    });
  }

  // Make Pro available again
  if (ride.pro_id) {
    await supabase
      .from('pro_profiles')
      .update({ is_available: true })
      .eq('user_id', ride.pro_id);
  }

  res.json({
    message: 'Ride cancelled',
    penalty_pct: penaltyPct,
    penalty_amount: penaltyAmount,
    cancellation,
  });
});

// ── GET /rides/:rideId ────────────────────────────────────────────────────
router.get('/:rideId', async (req, res) => {
  const { data, error } = await supabase
    .from('rides')
    .select('*')
    .eq('id', req.params.rideId)
    .single();

  if (error || !data) return res.status(404).json({ error: 'Ride not found' });
  res.json(data);
});

module.exports = router;
