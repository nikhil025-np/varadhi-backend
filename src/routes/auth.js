const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { v4: uuidv4 } = require('uuid');
const { Resend } = require('resend');

const OTP_TTL_MINUTES = 10;
const resend = new Resend(process.env.RESEND_API_KEY);

// ── helpers ────────────────────────────────────────────────────────────────

function extractDomain(email) {
  return email.split('@')[1]?.toLowerCase();
}

async function isDomainAllowed(domain) {
  const { data } = await supabase
    .from('allowed_domains')
    .select('domain')
    .eq('domain', domain)
    .eq('is_active', true)
    .single();
  return !!data;
}

async function generateAndStoreOTP(identifier) {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

  // Invalidate any previous unused codes for this identifier
  await supabase
    .from('otp_codes')
    .update({ used: true })
    .eq('identifier', identifier)
    .eq('used', false);

  await supabase.from('otp_codes').insert({
    identifier,
    code,
    expires_at: expiresAt.toISOString(),
  });

  return code;
}

async function sendOTPEmail(email, code) {
  await resend.emails.send({
    from: process.env.OTP_FROM_EMAIL || 'onboarding@resend.dev',
    to: email,
    subject: 'Your Varadhi Club OTP',
    html: `
      <div style="font-family:Inter,sans-serif;max-width:480px;margin:0 auto;background:#f8f5ef;border-radius:16px;padding:32px;">
        <div style="text-align:center;margin-bottom:24px;">
          <div style="background:#1a3a3a;display:inline-block;padding:12px 24px;border-radius:12px;">
            <span style="color:#e8c97a;font-size:22px;font-weight:800;letter-spacing:2px;">VARADHI CLUB</span>
          </div>
        </div>
        <h2 style="color:#1a3a3a;text-align:center;margin-bottom:8px;">Your OTP Code</h2>
        <p style="color:#555;text-align:center;margin-bottom:24px;">Use this code to verify your email address</p>
        <div style="background:#1a3a3a;border-radius:12px;padding:24px;text-align:center;margin-bottom:24px;">
          <span style="color:#e8c97a;font-size:42px;font-weight:800;letter-spacing:12px;">${code}</span>
        </div>
        <p style="color:#888;text-align:center;font-size:13px;">This code expires in <strong>10 minutes</strong>. Do not share it with anyone.</p>
        <hr style="border:none;border-top:1px solid #ddd;margin:24px 0;" />
        <p style="color:#aaa;text-align:center;font-size:11px;">Varadhi Club · Zero Strangers · Zero Commission</p>
      </div>
    `,
  });
}

// ── POST /auth/check-domain ────────────────────────────────────────────────
// Validates that the email domain is in the corporate allowlist
router.post('/check-domain', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  const domain = extractDomain(email);
  if (!domain) return res.status(400).json({ error: 'Invalid email format' });

  const allowed = await isDomainAllowed(domain);
  if (!allowed) {
    return res.status(403).json({
      error: 'Only corporate email addresses are allowed. Personal emails (Gmail, Yahoo, etc.) are not permitted.',
      domain,
    });
  }

  res.json({ allowed: true, domain });
});

// ── POST /auth/send-otp ────────────────────────────────────────────────────
// Sends OTP to email (or phone). In dev, OTP is always 492106.
router.post('/send-otp', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ error: 'email is required' });

  const domain = extractDomain(email);
  const allowed = await isDomainAllowed(domain);
  if (!allowed) {
    return res.status(403).json({ error: 'Email domain not allowed' });
  }

  const isMock = process.env.OTP_MOCK === 'true';
  const code = isMock ? '492106' : await generateAndStoreOTP(email);

  if (!isMock) {
    await generateAndStoreOTP(email);
  } else {
    // Store mock OTP in DB too so verify-otp works
    await supabase.from('otp_codes').update({ used: true }).eq('identifier', email).eq('used', false);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await supabase.from('otp_codes').insert({ identifier: email, code: '492106', expires_at: expiresAt.toISOString() });
  }

  console.log(`\n=============================`);
  console.log(`[OTP] Email : ${email}`);
  console.log(`[OTP] Code  : ${code}${isMock ? ' (MOCK)' : ''}`);
  console.log(`=============================\n`);

  if (!isMock) {
    try {
      await sendOTPEmail(email, code);
      console.log(`[OTP] Email sent to ${email}`);
    } catch (err) {
      console.error(`[OTP] Email delivery failed: ${err.message}`);
    }
  }

  res.json({
    message: isMock ? 'Mock mode: use OTP 492106' : 'OTP sent to your email',
    ...(isMock && { mock_otp: '492106' }),
  });
});

// ── POST /auth/verify-otp ──────────────────────────────────────────────────
// Verifies OTP and returns a Supabase session token
router.post('/verify-otp', async (req, res) => {
  const { email, otp, role } = req.body;
  if (!email || !otp) {
    return res.status(400).json({ error: 'email and otp are required' });
  }

  // Fetch the latest valid OTP for this email
  const { data: otpRecord } = await supabase
    .from('otp_codes')
    .select('*')
    .eq('identifier', email)
    .eq('code', otp)
    .eq('used', false)
    .gte('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .single();

  if (!otpRecord) {
    return res.status(401).json({ error: 'Invalid or expired OTP' });
  }

  // Mark OTP as used
  await supabase
    .from('otp_codes')
    .update({ used: true })
    .eq('id', otpRecord.id);

  // Upsert user in our users table
  const domain = extractDomain(email);
  const { data: existingUser } = await supabase
    .from('users')
    .select('*')
    .eq('email', email)
    .single();

  let userId;
  let isNewUser = false;

  if (existingUser) {
    userId = existingUser.id;
    // Mark verified if not already
    if (!existingUser.is_verified) {
      await supabase
        .from('users')
        .update({ is_verified: true })
        .eq('id', userId);
    }
  } else {
    // Create new user record
    const { data: newUser, error } = await supabase
      .from('users')
      .insert({
        email,
        role: role || 'member',
        corporate_domain: domain,
        is_verified: true,
      })
      .select()
      .single();

    if (error) return res.status(500).json({ error: 'Failed to create user' });
    userId = newUser.id;
    isNewUser = true;
  }

  res.json({
    message: 'OTP verified',
    user: {
      id: userId,
      email,
      role: existingUser?.role || role || 'member',
      is_new_user: isNewUser,
    },
  });
});

// ── GET /auth/me ───────────────────────────────────────────────────────────
// Returns user record by user_id (no session auth required for MVP local dev)
router.get('/me/:userId', async (req, res) => {
  const { userId } = req.params;
  const { data, error } = await supabase
    .from('users')
    .select('*')
    .eq('id', userId)
    .single();

  if (error || !data) return res.status(404).json({ error: 'User not found' });
  res.json(data);
});

module.exports = router;
