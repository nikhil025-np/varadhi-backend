require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const errorHandler = require('./middleware/errorHandler');
const supabase = require('./config/supabase');

const authRoutes     = require('./routes/auth');
const memberRoutes   = require('./routes/members');
const proRoutes      = require('./routes/pros');
const rideRoutes     = require('./routes/rides');
const ledgerRoutes   = require('./routes/ledger');
const referralRoutes = require('./routes/referrals');
const walletRoutes   = require('./routes/wallet');
const webhookRoutes  = require('./routes/webhooks');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Security & parsing ─────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({ origin: '*' }));

// Raw body for Razorpay webhook signature verification (must come before express.json)
app.use('/webhooks/razorpay', express.raw({ type: 'application/json' }));

app.use(express.json());

// Rate limiter — 100 requests per 15 minutes per IP
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many requests, please try again later.' },
}));

// ── Routes ─────────────────────────────────────────────────────────────────
app.get('/health', (_, res) => res.json({
  status: 'ok',
  app: 'varadhi-backend',
  version: '2.0.0',
  timestamp: new Date().toISOString(),
}));

app.use('/auth',      authRoutes);
app.use('/members',   memberRoutes);
app.use('/pros',      proRoutes);
app.use('/rides',     rideRoutes);
app.use('/ledger',    ledgerRoutes);
app.use('/referrals', referralRoutes);
app.use('/wallet',    walletRoutes);
app.use('/webhooks',  webhookRoutes);

// ── Error handler (must be last) ───────────────────────────────────────────
app.use(errorHandler);

// ── Friday Settlement Cron ─────────────────────────────────────────────────
// Runs every Friday at 11 PM IST — settles all unsettled Pro earnings
let cron = null;
try {
  cron = require('node-cron');
} catch {
  console.log('   [Cron] node-cron not installed — Friday settlement cron disabled');
  console.log('          Run: npm install node-cron  to enable it\n');
}

if (cron) {
  cron.schedule('0 23 * * 5', async () => {
    console.log('\n[Cron] 🕚 Friday settlement starting...');
    const { data: pros } = await supabase
      .from('pro_profiles')
      .select('user_id, upi_id');

    let settled = 0;
    for (const pro of (pros || [])) {
      // Fetch unsettled credits
      const { data: credits } = await supabase
        .from('ledger_entries')
        .select('id, amount')
        .eq('pro_id', pro.user_id)
        .eq('settled', false)
        .eq('direction', 'credit');

      const { data: debits } = await supabase
        .from('ledger_entries')
        .select('id, amount')
        .eq('pro_id', pro.user_id)
        .eq('settled', false)
        .eq('direction', 'debit');

      const gross = (credits || []).reduce((s, e) => s + e.amount, 0);
      const deductions = (debits || []).reduce((s, e) => s + e.amount, 0);
      const net = gross - deductions;

      if (net <= 0) continue;

      const allIds = [...(credits || []), ...(debits || [])].map(e => e.id);
      await supabase
        .from('ledger_entries')
        .update({ settled: true })
        .in('id', allIds);

      await supabase.from('ledger_entries').insert({
        pro_id: pro.user_id,
        type: 'settlement',
        amount: net,
        direction: 'credit',
        description: `Weekly UPI settlement — ₹${net.toFixed(2)}`,
        settled: true,
      });

      settled++;
      console.log(`[Cron]   Settled ₹${net.toFixed(2)} for pro ${pro.user_id} (UPI: ${pro.upi_id || 'not set'})`);
    }
    console.log(`[Cron] ✅ Settlement complete — ${settled} pros paid\n`);
  }, { timezone: 'Asia/Kolkata' });

  console.log('   [Cron] Friday settlement cron registered (runs every Fri 11 PM IST)');
}

app.listen(PORT, () => {
  console.log(`\n🟢 Varadhi Backend v2.0.0 running on http://localhost:${PORT}`);
  console.log(`   OTP mock mode : ${process.env.OTP_MOCK === 'true' ? 'ON (dev OTP = 492106)' : 'OFF'}`);
  console.log(`   Razorpay      : ${process.env.RAZORPAY_KEY_ID && !process.env.RAZORPAY_KEY_ID.startsWith('YOUR') ? 'LIVE' : 'MOCK (no keys)'}`);
  console.log(`   Environment   : ${process.env.NODE_ENV || 'development'}\n`);
});

module.exports = app;
