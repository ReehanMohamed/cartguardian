/**
 * CartGuardian — routes/auth.js
 *
 * Email-based OTP login flow:
 *   POST /api/auth/register   — create account, send verify OTP
 *   POST /api/auth/verify-email — verify email with OTP
 *   POST /api/auth/login      — send login OTP to email
 *   POST /api/auth/verify-otp — verify OTP, issue JWT cookie
 *   POST /api/auth/logout     — clear JWT cookie
 *   GET  /api/auth/me         — return current user
 *
 * No passwords stored. Login = email + 6-digit OTP sent by email.
 */
'use strict';

const express   = require('express');
const jwt       = require('jsonwebtoken');
const bcrypt    = require('bcryptjs');
const { body, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const router    = express.Router();
const { sendMail } = require('../config/mailer');
const { requireAuth } = require('../middleware/auth');

let db; // injected via router.db

// ── Helpers ───────────────────────────────────────────────────────

function generateOTP() {
  const len = parseInt(process.env.OTP_LENGTH || '6');
  return Array.from({ length: len }, () => Math.floor(Math.random() * 10)).join('');
}

function otpExpiresAt() {
  const mins = parseInt(process.env.OTP_EXPIRES_MINUTES || '10');
  return new Date(Date.now() + mins * 60 * 1000);
}

function issueJWT(user, tenantId, role) {
  return jwt.sign(
    { userId: user.id, email: user.email, name: user.name, tenantId, role },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || '7d' }
  );
}

function setCookie(res, token) {
  res.cookie('cg_token', token, {
    httpOnly: true,
    secure:   process.env.COOKIE_SECURE === 'true',
    sameSite: 'lax',
    maxAge:   7 * 24 * 60 * 60 * 1000, // 7 days
  });
}

function rejectIfInvalid(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }
  next();
}

// ── Email templates ───────────────────────────────────────────────

function otpEmailHTML(otp, type, name) {
  const label = type === 'login' ? 'login' : 'verify your email';
  return `
  <div style="font-family:-apple-system,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#fff">
    <div style="text-align:center;margin-bottom:32px">
      <span style="font-size:24px;font-weight:800;color:#6366f1">CartGuardian</span>
    </div>
    <h2 style="color:#1e293b;font-size:20px;margin-bottom:8px">
      ${type === 'login' ? 'Your login code' : 'Verify your email'}
    </h2>
    <p style="color:#64748b;margin-bottom:24px">
      ${name ? `Hi ${name}, use` : 'Use'} this code to ${label}.
      It expires in ${process.env.OTP_EXPIRES_MINUTES || 10} minutes.
    </p>
    <div style="background:#f1f5f9;border-radius:12px;padding:24px;text-align:center;margin-bottom:24px">
      <span style="font-size:36px;font-weight:800;letter-spacing:8px;color:#6366f1;font-family:monospace">
        ${otp}
      </span>
    </div>
    <p style="color:#94a3b8;font-size:13px">
      If you did not request this, you can safely ignore this email.
    </p>
    <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0"/>
    <p style="color:#cbd5e1;font-size:11px;text-align:center">CartGuardian — AI Cart Recovery</p>
  </div>`;
}

// ── Routes ────────────────────────────────────────────────────────

/**
 * POST /api/auth/register
 * Body: { email, name, storeName }
 * Creates user + tenant, sends email verification OTP.
 */
router.post('/register',
  body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
  body('name').trim().notEmpty().withMessage('Name is required').isLength({ max: 100 }),
  body('storeName').trim().notEmpty().withMessage('Store name is required').isLength({ max: 200 }),
  rejectIfInvalid,
  async (req, res) => {
    const { email, name, storeName } = req.body;
    const client = await db.connect();

    try {
      await client.query('BEGIN');

      // Check email not already registered
      const existing = await client.query(
        'SELECT id, email_verified FROM users WHERE email = $1', [email]
      );
      if (existing.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Email already registered. Please log in.' });
      }

      // Create user
      const userResult = await client.query(
        `INSERT INTO users (email, name, role, email_verified)
         VALUES ($1, $2, 'owner', false) RETURNING id, email, name`,
        [email, name]
      );
      const user = userResult.rows[0];

      // Create tenant for this user
      const tenantResult = await client.query(
        `INSERT INTO tenants (name, brand_tone, max_discount, allow_discounts, plan)
         VALUES ($1, $2, $3, true, 'beta') RETURNING id, api_key`,
        [storeName, process.env.DEFAULT_BRAND_TONE || 'friendly',
         parseInt(process.env.DEFAULT_MAX_DISCOUNT || '15')]
      );
      const tenant = tenantResult.rows[0];

      // Link user to tenant as owner
      await client.query(
        `INSERT INTO tenant_members (tenant_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [tenant.id, user.id]
      );

      // Create email verification OTP
      const otp = generateOTP();
      await client.query(
        `INSERT INTO otp_tokens (user_id, token, type, expires_at, ip_address)
         VALUES ($1, $2, 'verify_email', $3, $4)`,
        [user.id, otp, otpExpiresAt(), req.ip]
      );

      await client.query('COMMIT');

      // Send verification email
      await sendMail(
        email,
        'Verify your CartGuardian account',
        otpEmailHTML(otp, 'verify_email', name)
      );

      console.log(`[Auth] ✅ Registered: ${email} | tenant: ${storeName}`);
      res.status(201).json({
        message: 'Account created. Check your email for the verification code.',
        email,
      });

    } catch (err) {
      await client.query('ROLLBACK');
      console.error('[Auth] Register error:', err.message);
      res.status(500).json({ error: 'Registration failed. Please try again.' });
    } finally {
      client.release();
    }
  }
);

/**
 * POST /api/auth/verify-email
 * Body: { email, otp }
 * Verifies email, issues JWT cookie, returns user + tenant.
 */
router.post('/verify-email',
  body('email').isEmail().normalizeEmail(),
  body('otp').trim().notEmpty().isLength({ min: 4, max: 10 }),
  rejectIfInvalid,
  async (req, res) => {
    const { email, otp } = req.body;

    try {
      // Find user
      const userResult = await db.query(
        'SELECT id, email, name, email_verified FROM users WHERE email = $1 AND is_active = true',
        [email]
      );
      if (!userResult.rows.length) {
        return res.status(404).json({ error: 'Account not found.' });
      }
      const user = userResult.rows[0];

      // Find valid OTP
      const otpResult = await db.query(
        `SELECT id FROM otp_tokens
         WHERE user_id = $1 AND token = $2 AND type = 'verify_email'
           AND expires_at > NOW() AND used_at IS NULL`,
        [user.id, otp]
      );
      if (!otpResult.rows.length) {
        return res.status(400).json({ error: 'Invalid or expired code. Please try again.' });
      }

      // Mark OTP used + verify email
      await db.query('UPDATE otp_tokens SET used_at = NOW() WHERE id = $1', [otpResult.rows[0].id]);
      await db.query(
        'UPDATE users SET email_verified = true, last_login_at = NOW(), updated_at = NOW() WHERE id = $1',
        [user.id]
      );

      // Get tenant
      const tenantResult = await db.query(
        `SELECT t.id, t.name, t.api_key, tm.role
         FROM tenants t JOIN tenant_members tm ON tm.tenant_id = t.id
         WHERE tm.user_id = $1 LIMIT 1`,
        [user.id]
      );
      const tenant = tenantResult.rows[0];

      const token = issueJWT(user, tenant?.id, tenant?.role || 'owner');
      setCookie(res, token);

      res.json({
        message: 'Email verified. Welcome to CartGuardian!',
        user:    { id: user.id, email: user.email, name: user.name },
        tenant:  { id: tenant?.id, name: tenant?.name, apiKey: tenant?.api_key },
      });

    } catch (err) {
      console.error('[Auth] Verify-email error:', err.message);
      res.status(500).json({ error: 'Verification failed. Please try again.' });
    }
  }
);

/**
 * POST /api/auth/login
 * Body: { email }
 * Sends OTP to email if account exists and is verified.
 */
router.post('/login',
  body('email').isEmail().normalizeEmail().withMessage('Valid email required'),
  rejectIfInvalid,
  async (req, res) => {
    const { email } = req.body;

    try {
      const userResult = await db.query(
        'SELECT id, name, email_verified, is_active FROM users WHERE email = $1',
        [email]
      );

      // Always return same response to prevent email enumeration
      if (!userResult.rows.length || !userResult.rows[0].is_active) {
        return res.json({ message: 'If that email is registered, a login code has been sent.' });
      }

      const user = userResult.rows[0];

      if (!user.email_verified) {
        return res.status(403).json({
          error: 'Email not verified. Please check your inbox for the verification code.',
          needsVerification: true,
        });
      }

      // Invalidate old unused login OTPs for this user
      await db.query(
        `UPDATE otp_tokens SET used_at = NOW()
         WHERE user_id = $1 AND type = 'login' AND used_at IS NULL`,
        [user.id]
      );

      // Create new OTP
      const otp = generateOTP();
      await db.query(
        `INSERT INTO otp_tokens (user_id, token, type, expires_at, ip_address)
         VALUES ($1, $2, 'login', $3, $4)`,
        [user.id, otp, otpExpiresAt(), req.ip]
      );

      await sendMail(email, 'Your CartGuardian login code', otpEmailHTML(otp, 'login', user.name));

      console.log(`[Auth] 📧 Login OTP sent to ${email}`);
      res.json({ message: 'If that email is registered, a login code has been sent.' });

    } catch (err) {
      console.error('[Auth] Login error:', err.message);
      res.status(500).json({ error: 'Login failed. Please try again.' });
    }
  }
);

/**
 * POST /api/auth/verify-otp
 * Body: { email, otp }
 * Verifies login OTP, issues JWT cookie.
 */
router.post('/verify-otp',
  body('email').isEmail().normalizeEmail(),
  body('otp').trim().notEmpty().isLength({ min: 4, max: 10 }),
  rejectIfInvalid,
  async (req, res) => {
    const { email, otp } = req.body;

    try {
      const userResult = await db.query(
        'SELECT id, email, name, is_active FROM users WHERE email = $1',
        [email]
      );
      if (!userResult.rows.length || !userResult.rows[0].is_active) {
        return res.status(401).json({ error: 'Invalid code. Please try again.' });
      }
      const user = userResult.rows[0];

      const otpResult = await db.query(
        `SELECT id FROM otp_tokens
         WHERE user_id = $1 AND token = $2 AND type = 'login'
           AND expires_at > NOW() AND used_at IS NULL`,
        [user.id, otp]
      );
      if (!otpResult.rows.length) {
        return res.status(401).json({ error: 'Invalid or expired code. Please request a new one.' });
      }

      // Mark OTP used + update last login
      await db.query('UPDATE otp_tokens SET used_at = NOW() WHERE id = $1', [otpResult.rows[0].id]);
      await db.query(
        'UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1',
        [user.id]
      );

      // Get tenant
      const tenantResult = await db.query(
        `SELECT t.id, t.name, t.api_key, tm.role
         FROM tenants t JOIN tenant_members tm ON tm.tenant_id = t.id
         WHERE tm.user_id = $1 AND t.is_active = true
         ORDER BY tm.created_at ASC LIMIT 1`,
        [user.id]
      );
      const tenant = tenantResult.rows[0];

      const token = issueJWT(user, tenant?.id, tenant?.role || 'owner');
      setCookie(res, token);

      console.log(`[Auth] ✅ Login: ${email}`);
      res.json({
        message: 'Logged in successfully.',
        user:    { id: user.id, email: user.email, name: user.name },
        tenant:  tenant ? { id: tenant.id, name: tenant.name, apiKey: tenant.api_key } : null,
      });

    } catch (err) {
      console.error('[Auth] Verify-OTP error:', err.message);
      res.status(500).json({ error: 'Verification failed. Please try again.' });
    }
  }
);

/**
 * POST /api/auth/logout
 * Clears the JWT cookie.
 */
router.post('/logout', (req, res) => {
  res.clearCookie('cg_token', { httpOnly: true, sameSite: 'lax' });
  res.json({ message: 'Logged out successfully.' });
});

/**
 * GET /api/auth/me
 * Returns current authenticated user and their tenant.
 */
router.get('/me', requireAuth, async (req, res) => {
  try {
    const userResult = await db.query(
      'SELECT id, email, name, role, last_login_at FROM users WHERE id = $1 AND is_active = true',
      [req.user.userId]
    );
    if (!userResult.rows.length) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const tenantResult = await db.query(
      `SELECT t.id, t.name, t.api_key, t.plan, t.brand_tone,
              t.max_discount, t.allow_discounts, t.risk_threshold,
              t.email_enabled, t.sms_enabled, tm.role
       FROM tenants t JOIN tenant_members tm ON tm.tenant_id = t.id
       WHERE tm.user_id = $1 AND t.is_active = true
       ORDER BY tm.created_at ASC`,
      [req.user.userId]
    );

    res.json({
      user:    userResult.rows[0],
      tenants: tenantResult.rows,
    });
  } catch (err) {
    console.error('[Auth] /me error:', err.message);
    res.status(500).json({ error: 'Failed to fetch profile.' });
  }
});

module.exports = (dbPool) => {
  db = dbPool;
  return router;
};
