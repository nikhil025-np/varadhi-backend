-- ============================================================
-- Varadhi Club Database Schema
-- Run this in Supabase SQL editor (Dashboard > SQL Editor)
-- ============================================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ============================================================
-- USERS (both Members and Pros share this table for auth)
-- ============================================================
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  email         TEXT UNIQUE NOT NULL,
  phone         TEXT,
  full_name     TEXT,
  role          TEXT NOT NULL CHECK (role IN ('member', 'pro')),
  is_verified   BOOLEAN DEFAULT false,
  corporate_domain TEXT,                  -- extracted from email, e.g. "tata.com"
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  updated_at    TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- OTP TABLE (short-lived, used for email/phone verification)
-- ============================================================
CREATE TABLE IF NOT EXISTS otp_codes (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  identifier  TEXT NOT NULL,              -- email or phone
  code        TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used        BOOLEAN DEFAULT false,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- Auto-delete expired OTPs (run via pg_cron or manually)
CREATE INDEX IF NOT EXISTS idx_otp_identifier ON otp_codes(identifier);
CREATE INDEX IF NOT EXISTS idx_otp_expires ON otp_codes(expires_at);

-- ============================================================
-- MEMBER PROFILES
-- ============================================================
CREATE TABLE IF NOT EXISTS member_profiles (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  first_name      TEXT NOT NULL,
  last_name       TEXT,
  phone           TEXT,
  plan            TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'premium')),
  plan_expires_at TIMESTAMPTZ,
  home_location   TEXT,
  work_location   TEXT,
  rides_today     INT DEFAULT 0,
  last_ride_date  DATE,
  referral_code   TEXT UNIQUE,            -- e.g. NIKHIL50
  referred_by     TEXT,                   -- referral code used at signup
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- PRO (DRIVER) PROFILES
-- ============================================================
CREATE TABLE IF NOT EXISTS pro_profiles (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  first_name      TEXT NOT NULL,
  last_name       TEXT,
  phone           TEXT NOT NULL,
  vehicle_type    TEXT NOT NULL CHECK (vehicle_type IN ('bike', 'scooty')),
  vehicle_number  TEXT,
  licence_number  TEXT,
  route_from      TEXT,
  route_to        TEXT,
  is_active       BOOLEAN DEFAULT true,
  is_available    BOOLEAN DEFAULT false,  -- online/offline toggle
  rating          NUMERIC(3,2) DEFAULT 5.0,
  total_rides     INT DEFAULT 0,
  upi_id          TEXT,                   -- for weekly settlements
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- SUBSCRIPTIONS (₹99/month Member Premium Club)
-- ============================================================
CREATE TABLE IF NOT EXISTS subscriptions (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID REFERENCES users(id) ON DELETE CASCADE,
  plan            TEXT NOT NULL DEFAULT 'premium',
  amount          INT NOT NULL DEFAULT 99,   -- in INR
  payment_method  TEXT CHECK (payment_method IN ('upi', 'card', 'netbanking')),
  payment_ref     TEXT,                      -- Razorpay order/payment ID
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','expired','failed')),
  starts_at       TIMESTAMPTZ,
  expires_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);

-- ============================================================
-- RIDES
-- ============================================================
CREATE TABLE IF NOT EXISTS rides (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  member_id       UUID REFERENCES users(id),
  pro_id          UUID REFERENCES users(id),
  pickup_location TEXT NOT NULL,
  drop_location   TEXT NOT NULL,
  vehicle_type    TEXT NOT NULL CHECK (vehicle_type IN ('bike', 'scooty')),
  fare_type       TEXT NOT NULL DEFAULT 'flat' CHECK (fare_type IN ('flat', 'surge')),
  fare_amount     INT,                        -- in INR
  status          TEXT NOT NULL DEFAULT 'requested'
                    CHECK (status IN ('requested','matched','started','completed','cancelled')),
  requested_at    TIMESTAMPTZ DEFAULT NOW(),
  matched_at      TIMESTAMPTZ,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  cancelled_at    TIMESTAMPTZ,
  cancelled_by    TEXT CHECK (cancelled_by IN ('member','pro')),
  cancel_reason   TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rides_member ON rides(member_id);
CREATE INDEX IF NOT EXISTS idx_rides_pro ON rides(pro_id);
CREATE INDEX IF NOT EXISTS idx_rides_status ON rides(status);

-- ============================================================
-- LEDGER ENTRIES (earnings + deductions for Pros)
-- ============================================================
CREATE TABLE IF NOT EXISTS ledger_entries (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  pro_id          UUID REFERENCES users(id),
  ride_id         UUID REFERENCES rides(id),
  type            TEXT NOT NULL CHECK (type IN ('earning','deduction','settlement','bonus')),
  amount          INT NOT NULL,               -- in INR, always positive
  direction       TEXT NOT NULL CHECK (direction IN ('credit','debit')),
  description     TEXT,
  settled         BOOLEAN DEFAULT false,
  settlement_ref  TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ledger_pro ON ledger_entries(pro_id);
CREATE INDEX IF NOT EXISTS idx_ledger_settled ON ledger_entries(settled);

-- ============================================================
-- CANCELLATION PENALTIES
-- ============================================================
CREATE TABLE IF NOT EXISTS cancellations (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  ride_id         UUID REFERENCES rides(id),
  cancelled_by    TEXT NOT NULL CHECK (cancelled_by IN ('member','pro')),
  user_id         UUID REFERENCES users(id),
  time_to_ride_mins INT,                     -- minutes before scheduled pickup
  penalty_pct     INT,                        -- 50 or 100 for member, 25 for pro
  penalty_amount  INT,                        -- in INR
  applied         BOOLEAN DEFAULT false,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ============================================================
-- REFERRALS
-- ============================================================
CREATE TABLE IF NOT EXISTS referrals (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  referrer_id     UUID REFERENCES users(id),
  referred_id     UUID REFERENCES users(id),
  referral_code   TEXT NOT NULL,
  reward_amount   INT DEFAULT 50,             -- ₹50 per referral
  rewarded        BOOLEAN DEFAULT false,
  rewarded_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(referrer_id, referred_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_code ON referrals(referral_code);

-- ============================================================
-- CORPORATE DOMAIN ALLOWLIST
-- (only users with these email domains can register)
-- ============================================================
CREATE TABLE IF NOT EXISTS allowed_domains (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  domain      TEXT UNIQUE NOT NULL,           -- e.g. "tata.com", "infosys.com"
  company     TEXT,
  is_active   BOOLEAN DEFAULT true,
  added_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Seed a few sample domains for local dev
INSERT INTO allowed_domains (domain, company) VALUES
  ('tata.com', 'Tata Group'),
  ('infosys.com', 'Infosys'),
  ('wipro.com', 'Wipro'),
  ('varadhi.club', 'Varadhi Club (internal)'),
  ('gmail.com', 'Demo/Dev only')
ON CONFLICT DO NOTHING;

-- ============================================================
-- WALLETS (V-MINUTES balance per member)
-- ============================================================
CREATE TABLE IF NOT EXISTS wallets (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id         UUID UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  v_minutes       NUMERIC NOT NULL DEFAULT 0,    -- current V-MINUTES balance
  buffer_balance  NUMERIC NOT NULL DEFAULT 100,  -- ₹100 buffer for first ride
  updated_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallets_user ON wallets(user_id);

-- ============================================================
-- WALLET TRANSACTIONS (top-ups, deductions, bonuses)
-- ============================================================
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id               UUID REFERENCES users(id) ON DELETE CASCADE,
  type                  TEXT NOT NULL CHECK (type IN ('topup','deduction','bonus','refund')),
  v_minutes             NUMERIC NOT NULL DEFAULT 0,
  amount                NUMERIC NOT NULL DEFAULT 0,   -- INR amount (0 for bonus/deduction)
  description           TEXT,
  razorpay_order_id     TEXT,
  razorpay_payment_id   TEXT,
  status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','completed','failed')),
  created_at            TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_tx_user    ON wallet_transactions(user_id);
CREATE INDEX IF NOT EXISTS idx_wallet_tx_order   ON wallet_transactions(razorpay_order_id);
CREATE INDEX IF NOT EXISTS idx_wallet_tx_status  ON wallet_transactions(status);

-- ============================================================
-- UPDATED_AT trigger helper
-- ============================================================
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_updated ON users;
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_member_updated ON member_profiles;
CREATE TRIGGER trg_member_updated BEFORE UPDATE ON member_profiles
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_pro_updated ON pro_profiles;
CREATE TRIGGER trg_pro_updated BEFORE UPDATE ON pro_profiles
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_wallets_updated ON wallets;
CREATE TRIGGER trg_wallets_updated BEFORE UPDATE ON wallets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================
-- ROW LEVEL SECURITY (basic — expand as needed)
-- ============================================================
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE member_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE pro_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE rides ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallet_transactions ENABLE ROW LEVEL SECURITY;

-- Service role bypasses RLS — our Express backend uses service role key
-- so no additional policies needed for server-side operations.
-- Add client-facing policies here if you later use Supabase JS client directly from the app.
