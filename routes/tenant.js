/**
 * CartGuardian — routes/tenant.js
 * Protected tenant management routes.
 * All routes require valid JWT (requireAuth middleware).
 *
 *   GET    /api/tenant/settings     — get current tenant config
 *   PUT    /api/tenant/settings     — update tenant config
 *   GET    /api/tenant/script-tag   — get ready-to-paste <script> tag
 *   POST   /api/tenant/regenerate-key — rotate API key
 *   GET    /api/tenant/stats        — dashboard stats
 */
'use strict';

const express = require('express');
const { body, validationResult } = require('express-validator');
const router  = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');

let db;
let agent4;

function rejectIfInvalid(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) return res.status(400).json({ error: errors.array()[0].msg });
  next();
}

/**
 * GET /api/tenant/settings
 */
router.get('/settings', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT t.id, t.name, t.domain, t.brand_tone, t.max_discount,
              t.allow_discounts, t.human_review_above, t.risk_threshold,
              t.sms_enabled, t.email_enabled, t.sms_delay_min,
              t.email_delay_min, t.plan, t.api_key, t.created_at
       FROM tenants t
       JOIN tenant_members tm ON tm.tenant_id = t.id
       WHERE tm.user_id = $1 AND t.id = $2 AND t.is_active = true`,
      [req.user.userId, req.user.tenantId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Tenant not found.' });
    res.json({ tenant: result.rows[0] });
  } catch (err) {
    console.error('[Tenant] settings error:', err.message);
    res.status(500).json({ error: 'Failed to load settings.' });
  }
});

/**
 * PUT /api/tenant/settings
 * Owner or admin only.
 */
router.put('/settings',
  requireAuth,
  requireRole('owner', 'admin'),
  body('name').optional().trim().notEmpty().isLength({ max: 200 }),
  body('domain').optional().trim().isURL({ require_protocol: false }).isLength({ max: 255 }),
  body('brand_tone').optional().isIn(['friendly','professional','urgent','luxury']),
  body('max_discount').optional().isInt({ min: 0, max: 50 }),
  body('allow_discounts').optional().isBoolean(),
  body('human_review_above').optional().isFloat({ min: 0 }),
  body('risk_threshold').optional().isInt({ min: 10, max: 100 }),
  body('email_enabled').optional().isBoolean(),
  body('sms_enabled').optional().isBoolean(),
  body('sms_delay_min').optional().isInt({ min: 1, max: 1440 }),
  body('email_delay_min').optional().isInt({ min: 1, max: 1440 }),
  rejectIfInvalid,
  async (req, res) => {
    const allowed = [
      'name','domain','brand_tone','max_discount','allow_discounts',
      'human_review_above','risk_threshold','email_enabled','sms_enabled',
      'sms_delay_min','email_delay_min',
    ];
    const updates = {};
    allowed.forEach(k => { if (req.body[k] !== undefined) updates[k] = req.body[k]; });

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'No valid fields to update.' });
    }

    try {
      const setClauses = Object.keys(updates)
        .map((k, i) => `${k} = $${i + 2}`)
        .join(', ');
      const values = [req.user.tenantId, ...Object.values(updates)];

      await db.query(
        `UPDATE tenants SET ${setClauses}, updated_at = NOW() WHERE id = $1`,
        values
      );
      res.json({ message: 'Settings updated.' });
    } catch (err) {
      console.error('[Tenant] update error:', err.message);
      res.status(500).json({ error: 'Update failed.' });
    }
  }
);

/**
 * GET /api/tenant/script-tag
 * Returns the ready-to-paste <script> tag for this tenant.
 */
router.get('/script-tag', requireAuth, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT api_key FROM tenants WHERE id = $1', [req.user.tenantId]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Tenant not found.' });

    const appUrl = process.env.APP_URL || 'http://localhost:3000';
    const wsUrl  = appUrl.replace(/^http/, 'ws');
    const apiKey = result.rows[0].api_key;

    const scriptTag = `<script\n  src="${appUrl}/plugin/tracker.js"\n  data-server="${wsUrl}"\n  data-api-key="${apiKey}">\n</script>`;

    res.json({ scriptTag, appUrl, wsUrl, tenantId: req.user.tenantId, apiKey });
  } catch (err) {
    console.error('[Tenant] script-tag error:', err.message);
    res.status(500).json({ error: 'Failed to generate script tag.' });
  }
});

/**
 * POST /api/tenant/regenerate-key
 * Rotates the tenant API key. Owner only.
 */
router.post('/regenerate-key',
  requireAuth,
  requireRole('owner'),
  async (req, res) => {
    try {
      const result = await db.query(
        `UPDATE tenants
         SET api_key = encode(gen_random_bytes(32), 'hex'), updated_at = NOW()
         WHERE id = $1 RETURNING api_key`,
        [req.user.tenantId]
      );
      res.json({ message: 'API key rotated.', apiKey: result.rows[0].api_key });
    } catch (err) {
      console.error('[Tenant] regenerate-key error:', err.message);
      res.status(500).json({ error: 'Failed to rotate key.' });
    }
  }
);

/**
 * GET /api/tenant/stats
 */
router.get('/stats', requireAuth, async (req, res) => {
  try {
    const days  = Math.min(parseInt(req.query.days) || 7, 90);
    const stats = await agent4.getDashboardStats(req.user.tenantId, days);
    res.json({ stats, days });
  } catch (err) {
    console.error('[Tenant] stats error:', err.message);
    res.status(500).json({ error: 'Failed to load stats.' });
  }
});

module.exports = (dbPool, analyticsEngine) => {
  db     = dbPool;
  agent4 = analyticsEngine;
  return router;
};
