/**
 * CartGuardian — Agent 3: The Follower
 * agents/recoveryOrchestrator.js
 *
 * Cron job: finds abandoned sessions and sends recovery emails/SMS.
 * Beta: email and SMS are opt-in via BETA_EMAIL_ENABLED / BETA_SMS_ENABLED.
 * Mutex lock prevents overlapping runs.
 * All queries parameterized — no string concat.
 * All config from environment.
 */

'use strict';

const cron       = require('node-cron');
const nodemailer = require('nodemailer');

// ── Config from environment ───────────────────────────────────────
const CRON_SCHEDULE    = process.env.RECOVERY_CRON_SCHEDULE || '* * * * *'; // every 60s
const EMAIL_ENABLED    = process.env.BETA_EMAIL_ENABLED === 'true';
const SMS_ENABLED      = process.env.BETA_SMS_ENABLED   === 'true';
const BATCH_SIZE       = parseInt(process.env.RECOVERY_BATCH_SIZE || '10');

let db;   // injected via init()
const LOCK = { running: false }; // Beta in-process mutex (use Redis in production)

/** Initialise Agent 3 with the DB pool and start the cron scheduler */
function init(dbPool) {
  db = dbPool;

  cron.schedule(CRON_SCHEDULE, async () => {
    if (LOCK.running) {
      if (process.env.NODE_ENV === 'development') {
        console.log('[Agent 3] ⏭️  Previous run still active — skipping tick');
      }
      return;
    }
    LOCK.running = true;
    try {
      if (EMAIL_ENABLED) await processEmailQueue();
      if (SMS_ENABLED)   await processSMSQueue();
    } catch (err) {
      console.error('[Agent 3] Queue processing error:', err.message);
    } finally {
      LOCK.running = false;
    }
  });

  console.log(`[Agent 3] ✅ Recovery scheduler started | schedule="${CRON_SCHEDULE}" | email=${EMAIL_ENABLED} | sms=${SMS_ENABLED}`);
}

// ── Email Queue ───────────────────────────────────────────────────

async function processEmailQueue() {
  const smtp = getSmtpConfig();
  if (!smtp.host || !smtp.user) {
    console.warn('[Agent 3] Email enabled but SMTP_HOST/SMTP_USER not configured — skipping');
    return;
  }

  // Parameterized query — FIX #4: tenant_id in NOT EXISTS subquery
  const { rows } = await db.query(
    `SELECT s.session_id, s.customer_email, s.cart_value, s.cart_items,
            s.tenant_id, t.email_delay_min, t.brand_tone, t.name AS store_name,
            t.max_discount, t.allow_discounts
     FROM sessions s
     JOIN tenants t ON t.id = s.tenant_id
     WHERE s.status = 'abandoned'
       AND s.customer_email IS NOT NULL
       AND s.updated_at < NOW() - (t.email_delay_min * INTERVAL '1 minute')
       AND NOT EXISTS (
         SELECT 1 FROM recovery_messages r
         WHERE r.session_id = s.session_id
           AND r.tenant_id  = s.tenant_id
           AND r.channel    = 'email'
       )
     LIMIT $1`,
    [BATCH_SIZE]
  );

  if (rows.length > 0) {
    console.log(`[Agent 3] 📧 Processing ${rows.length} email recovery session(s)`);
  }

  for (const session of rows) {
    await sendRecoveryEmail(session, smtp);
  }
}

// ── SMS Queue ─────────────────────────────────────────────────────

async function processSMSQueue() {
  const twilioSid   = process.env.TWILIO_SID;
  const twilioToken = process.env.TWILIO_TOKEN;
  const twilioFrom  = process.env.TWILIO_FROM;

  if (!twilioSid || !twilioToken || !twilioFrom) {
    console.warn('[Agent 3] SMS enabled but Twilio credentials not configured — skipping');
    return;
  }

  // Parameterized query — FIX #4: tenant_id in NOT EXISTS subquery
  const { rows } = await db.query(
    `SELECT s.session_id, s.customer_phone, s.cart_value, s.cart_items,
            s.tenant_id, t.sms_delay_min, t.brand_tone, t.name AS store_name
     FROM sessions s
     JOIN tenants t ON t.id = s.tenant_id
     WHERE s.status = 'abandoned'
       AND s.customer_phone IS NOT NULL
       AND t.sms_enabled = true
       AND s.updated_at BETWEEN NOW() - (t.sms_delay_min * INTERVAL '1 minute')
                            AND NOW() - (t.sms_delay_min * INTERVAL '2 minutes')
       AND NOT EXISTS (
         SELECT 1 FROM recovery_messages r
         WHERE r.session_id = s.session_id
           AND r.tenant_id  = s.tenant_id
           AND r.channel    IN ('sms', 'whatsapp')
       )
     LIMIT $1`,
    [BATCH_SIZE]
  );

  if (rows.length > 0) {
    console.log(`[Agent 3] 📱 Processing ${rows.length} SMS recovery session(s)`);
  }

  for (const session of rows) {
    await sendRecoverySMS(session, twilioSid, twilioToken, twilioFrom);
  }
}

// ── Senders ───────────────────────────────────────────────────────

async function sendRecoveryEmail(session, smtp) {
  const transporter = nodemailer.createTransport({
    host:   smtp.host,
    port:   smtp.port,
    secure: smtp.secure,
    auth:   { user: smtp.user, pass: smtp.pass },
  });

  const items    = Array.isArray(session.cart_items) ? session.cart_items : [];
  const itemHtml = items.length
    ? items.map(i => `<li>${escapeHtml(i.name || String(i))}</li>`).join('')
    : '<li>Your selected items</li>';

  const storeName  = escapeHtml(session.store_name || 'our store');
  const cartValue  = parseFloat(session.cart_value || 0).toFixed(2);

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:520px;margin:0 auto;color:#1e293b">
      <div style="background:linear-gradient(135deg,#6366f1,#8b5cf6);padding:28px;border-radius:12px 12px 0 0;text-align:center">
        <h1 style="color:white;font-size:22px;margin:0">You left something behind 🛒</h1>
      </div>
      <div style="background:#ffffff;padding:28px;border:1px solid #e2e8f0;border-top:none">
        <p>Hi there! Your cart at <strong>${storeName}</strong> is still waiting:</p>
        <ul style="background:#f8fafc;border-radius:8px;padding:16px 16px 16px 32px">${itemHtml}</ul>
        <p>Cart total: <strong style="font-size:18px;color:#6366f1">$${cartValue}</strong></p>
        <div style="text-align:center;margin:24px 0">
          <a href="#" style="background:#6366f1;color:white;padding:14px 32px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;display:inline-block">
            Complete Your Order →
          </a>
        </div>
        <p style="color:#64748b;font-size:13px">This offer expires soon. Complete your order to avoid missing out.</p>
      </div>
      <div style="background:#f8fafc;padding:12px;border-radius:0 0 12px 12px;text-align:center">
        <p style="color:#94a3b8;font-size:11px;margin:0">Sent by CartGuardian Recovery System</p>
      </div>
    </div>
  `;

  try {
    await transporter.sendMail({
      from:    smtp.from,
      to:      session.customer_email,
      subject: `You left something in your cart at ${storeName}`,
      html,
    });

    // Parameterized insert
    await db.query(
      `INSERT INTO recovery_messages (tenant_id, session_id, channel, message, sent_at)
       VALUES ($1, $2, 'email', $3, NOW())`,
      [session.tenant_id, session.session_id, `Recovery email sent to ${session.customer_email}`]
    );

    console.log(`[Agent 3] 📧 Email sent → ${session.customer_email}`);
  } catch (err) {
    console.error('[Agent 3] Email send failed:', err.message);
  }
}

async function sendRecoverySMS(session, sid, token, from) {
  const items     = Array.isArray(session.cart_items) ? session.cart_items : [];
  const itemNames = items.slice(0, 2).map(i => i.name || String(i)).join(', ');
  const cartValue = parseFloat(session.cart_value || 0).toFixed(2);

  // Keep SMS under 160 chars
  const body = `Hi! You left ${itemNames || 'items'} ($${cartValue}) in your cart at ${session.store_name || 'our store'}. Complete your order: [link]`
    .slice(0, 155);

  try {
    // Dynamic require so SMS works even if twilio is not installed
    const twilio = require('twilio');
    const client = twilio(sid, token);
    await client.messages.create({ to: session.customer_phone, from, body });

    await db.query(
      `INSERT INTO recovery_messages (tenant_id, session_id, channel, message, sent_at)
       VALUES ($1, $2, 'sms', $3, NOW())`,
      [session.tenant_id, session.session_id, body]
    );

    console.log(`[Agent 3] 📱 SMS sent → ${session.customer_phone}`);
  } catch (err) {
    console.error('[Agent 3] SMS send failed:', err.message);
  }
}

// ── Helpers ───────────────────────────────────────────────────────

function getSmtpConfig() {
  return {
    host:   process.env.SMTP_HOST   || '',
    port:   parseInt(process.env.SMTP_PORT   || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    user:   process.env.SMTP_USER   || '',
    pass:   process.env.SMTP_PASS   || '',
    from:   process.env.SMTP_FROM   || process.env.SMTP_USER || '',
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

module.exports = { init };
