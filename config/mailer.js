/**
 * CartGuardian — config/mailer.js
 * Shared nodemailer transporter. All config read from .env.
 */
'use strict';

const nodemailer = require('nodemailer');

let _transporter = null;

function getTransporter() {
  if (_transporter) return _transporter;
  _transporter = nodemailer.createTransport({
    host:   process.env.SMTP_HOST,
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    auth:   { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return _transporter;
}

async function sendMail(to, subject, html) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER) {
    console.warn('[Mailer] SMTP not configured — skipping email to:', to);
    return false;
  }
  try {
    await getTransporter().sendMail({
      from: process.env.SMTP_FROM || process.env.SMTP_USER,
      to, subject, html,
    });
    console.log(`[Mailer] ✅ Sent to ${to}`);
    return true;
  } catch (err) {
    console.error('[Mailer] ❌ Error:', err.message);
    return false;
  }
}

module.exports = { sendMail };
