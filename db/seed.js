/**
 * CartGuardian — db/seed.js
 * Seeds the beta tenant using BETA_TENANT_* values from .env
 * Called automatically at server startup.
 * Safe to run multiple times (ON CONFLICT DO NOTHING).
 */

'use strict';

const db = require('./index');

async function seedBetaTenant() {
  const tenantId   = process.env.BETA_TENANT_ID;
  const tenantName = process.env.BETA_TENANT_NAME  || 'Beta Store';
  const brandTone  = process.env.BETA_BRAND_TONE   || 'friendly';
  const maxDiscount= parseInt(process.env.BETA_MAX_DISCOUNT || '10');
  const allowDisc  = process.env.BETA_ALLOW_DISCOUNTS !== 'false';
  const reviewAbove= parseFloat(process.env.BETA_HUMAN_REVIEW_ABOVE || '500');
  const smsEnabled = process.env.BETA_SMS_ENABLED   === 'true';
  const emailEnabled = process.env.BETA_EMAIL_ENABLED === 'true';
  const smsDelay   = parseInt(process.env.BETA_SMS_DELAY_MIN   || '8');
  const emailDelay = parseInt(process.env.BETA_EMAIL_DELAY_MIN || '60');

  if (!tenantId) {
    console.warn('[Seed] BETA_TENANT_ID not set in .env — skipping tenant seed');
    return;
  }

  await db.query(
    `INSERT INTO tenants
       (id, name, brand_tone, max_discount, allow_discounts,
        human_review_above, sms_enabled, email_enabled,
        sms_delay_min, email_delay_min)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
     ON CONFLICT (id) DO UPDATE SET
       name               = EXCLUDED.name,
       brand_tone         = EXCLUDED.brand_tone,
       max_discount       = EXCLUDED.max_discount,
       allow_discounts    = EXCLUDED.allow_discounts,
       human_review_above = EXCLUDED.human_review_above,
       sms_enabled        = EXCLUDED.sms_enabled,
       email_enabled      = EXCLUDED.email_enabled,
       sms_delay_min      = EXCLUDED.sms_delay_min,
       email_delay_min    = EXCLUDED.email_delay_min,
       updated_at         = NOW()`,
    [tenantId, tenantName, brandTone, maxDiscount, allowDisc,
     reviewAbove, smsEnabled, emailEnabled, smsDelay, emailDelay]
  );

  console.log(`[Seed] Beta tenant ready: "${tenantName}" (${tenantId})`);
}

module.exports = seedBetaTenant;
