-- ============================================================
-- Varadhi Club — Supabase RPC Functions
-- Run this in Supabase SQL Editor AFTER schema.sql
-- ============================================================

-- ── increment_pro_rides ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION increment_pro_rides(p_user_id UUID)
RETURNS VOID AS $$
BEGIN
  UPDATE pro_profiles
  SET total_rides = total_rides + 1
  WHERE user_id = p_user_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ── credit_v_minutes ──────────────────────────────────────────────────────
-- Safely adds V-MINUTES to a user's wallet (creates wallet if missing)
CREATE OR REPLACE FUNCTION credit_v_minutes(p_user_id UUID, p_minutes NUMERIC)
RETURNS VOID AS $$
BEGIN
  INSERT INTO wallets (user_id, v_minutes, buffer_balance)
  VALUES (p_user_id, p_minutes, 100)
  ON CONFLICT (user_id) DO UPDATE
    SET v_minutes   = wallets.v_minutes + p_minutes,
        updated_at  = NOW();
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ── deduct_v_minutes ──────────────────────────────────────────────────────
-- Safely deducts V-MINUTES (floors at 0, never goes negative)
CREATE OR REPLACE FUNCTION deduct_v_minutes(p_user_id UUID, p_minutes NUMERIC)
RETURNS VOID AS $$
BEGIN
  UPDATE wallets
  SET v_minutes  = GREATEST(0, v_minutes - p_minutes),
      updated_at = NOW()
  WHERE user_id = p_user_id;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

-- ── get_wallet_balance ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION get_wallet_balance(p_user_id UUID)
RETURNS NUMERIC AS $$
DECLARE
  balance NUMERIC;
BEGIN
  SELECT v_minutes INTO balance FROM wallets WHERE user_id = p_user_id;
  RETURN COALESCE(balance, 0);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
