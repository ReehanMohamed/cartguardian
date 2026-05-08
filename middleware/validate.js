/**
 * CartGuardian — middleware/validate.js
 *
 * Central input validation and sanitisation.
 * All whitelists live here — add new event/intervention types here only.
 * Prevents SQL injection, XSS, and malformed inputs across all agents.
 */

'use strict';

const { validationResult } = require('express-validator');

// ── Whitelists ────────────────────────────────────────────────────

/**
 * All browser event types tracker.js is allowed to emit.
 * Any event not in this set is silently dropped by Agent 1.
 * To add a new event: add it here AND add its weight in .env.
 */
const ALLOWED_EVENT_TYPES = new Set([
  'exit_intent',
  'back_button',
  'tab_switch',
  'price_hover',
  'returns_hover',
  'idle',
  'form_error',
  'payment_stall',
  'size_confusion',
  'scroll_depth_down',
  'add_to_cart',
  'page_view',
]);

/**
 * Friction labels Agent 1 can assign to a session.
 * Maps from event type to friction label (defined in behaviorScout.js).
 */
const ALLOWED_FRICTION_TYPES = new Set([
  'returns_doubt',
  'price_doubt',
  'comparison_shopping',
  'form_friction',
  'payment_doubt',
  'size_confusion',
  'shipping_doubt',
]);

/**
 * Intervention types Agent 2 can send to the browser.
 * Guest login (promote_guest) intentionally excluded.
 */
const ALLOWED_INTERVENTION_TYPES = new Set([
  'returns_badge',
  'price_note',
  'social_proof',
  'highlight_field',
  'trust_signals',
  'size_recommendation',
  'shipping_note',
]);

// ── Sanitisers ────────────────────────────────────────────────────

/**
 * Validate UUID v4 format.
 * @param  {*}      input  - Any value
 * @returns {string|null}  - Cleaned UUID string, or null if invalid
 */
function sanitizeUUID(input) {
  if (typeof input !== 'string') return null;
  const clean = input.trim();
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return UUID_V4.test(clean) ? clean : null;
}

/**
 * Validate event type against whitelist.
 * @param  {*}      input
 * @returns {string|null}
 */
function sanitizeEventType(input) {
  if (typeof input !== 'string') return null;
  const clean = input.trim().toLowerCase();
  return ALLOWED_EVENT_TYPES.has(clean) ? clean : null;
}

/**
 * Validate and clamp a cart value.
 * @param  {*}      input
 * @returns {number}       Non-negative float, max 9,999,999.99
 */
function sanitizeCartValue(input) {
  const val = parseFloat(input);
  if (isNaN(val) || val < 0) return 0;
  return Math.min(val, 9_999_999.99);
}

/**
 * Strip HTML, SQL-risky characters, and trim free-text strings.
 * @param  {*}      input
 * @param  {number} maxLength  - Max allowed character length (default 255)
 * @returns {string}
 */
function sanitizeText(input, maxLength = 255) {
  if (typeof input !== 'string') return '';
  return input
    .trim()
    .replace(/<[^>]*>/g, '')     // strip HTML tags
    .replace(/['"`;<>]/g, '')    // strip SQL/XSS risky chars
    .slice(0, maxLength);
}

/**
 * Express middleware — reject request if express-validator found errors.
 * Use after param/body validator chains in route definitions.
 */
function rejectIfInvalid(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error:  'Validation failed',
      fields: errors.array().map(e => ({ field: e.path, msg: e.msg })),
    });
  }
  next();
}

module.exports = {
  ALLOWED_EVENT_TYPES,
  ALLOWED_FRICTION_TYPES,
  ALLOWED_INTERVENTION_TYPES,
  sanitizeUUID,
  sanitizeEventType,
  sanitizeCartValue,
  sanitizeText,
  rejectIfInvalid,
};
