/**
 * CartGuardian — Agent 1: The Watcher
 * agents/behaviorScout.js
 *
 * Tracks visitor behaviour via WebSocket events.
 * Scores each event using a weighted table.
 * Fires a high-risk alert when score crosses RISK_THRESHOLD.
 * Fires once per session only (interventionFired flag).
 *
 * All thresholds and TTLs come from environment variables.
 * No hardcoded magic numbers.
 */

'use strict';

const NodeCache = require('node-cache');
const { sanitizeEventType, sanitizeCartValue } = require('../middleware/validate');

// ── Config from environment ───────────────────────────────────────
const SESSION_TTL  = parseInt(process.env.SESSION_TTL_SECONDS  || '7200');
const RISK_THRESHOLD = parseInt(process.env.RISK_THRESHOLD     || '40');
const IDLE_BONUS_AFTER = parseInt(process.env.IDLE_BONUS_AFTER || '2');   // extra points after N idles
const IDLE_BONUS_PTS   = parseInt(process.env.IDLE_BONUS_PTS   || '8');

// Session cache — stores live session state per tenantId:sessionId
// TTL from env (default 2 hours). Cleanup every 5 minutes.
const sessionCache = new NodeCache({
  stdTTL:      SESSION_TTL,
  checkperiod: Math.floor(SESSION_TTL / 24),
});

// ── Risk weight table ─────────────────────────────────────────────
// All weights configurable via env: WEIGHT_EXIT_INTENT=50
// Falls back to these defaults if env not set.
const WEIGHTS = {
  exit_intent:        parseInt(process.env.WEIGHT_EXIT_INTENT        || '50'),
  back_button:        parseInt(process.env.WEIGHT_BACK_BUTTON        || '30'),
  tab_switch:         parseInt(process.env.WEIGHT_TAB_SWITCH         || '20'),
  price_hover:        parseInt(process.env.WEIGHT_PRICE_HOVER        || '20'),
  returns_hover:      parseInt(process.env.WEIGHT_RETURNS_HOVER      || '18'),
  form_error:         parseInt(process.env.WEIGHT_FORM_ERROR         || '20'),
  payment_stall:      parseInt(process.env.WEIGHT_PAYMENT_STALL      || '18'),
  size_confusion:     parseInt(process.env.WEIGHT_SIZE_CONFUSION     || '15'),
  idle:               parseInt(process.env.WEIGHT_IDLE               || '15'),
  scroll_depth_down:  parseInt(process.env.WEIGHT_SCROLL_DEPTH_DOWN  || '-5'),
  add_to_cart:        parseInt(process.env.WEIGHT_ADD_TO_CART        || '0'),
  page_view:          parseInt(process.env.WEIGHT_PAGE_VIEW          || '0'),
};

// ── Friction label mapping ────────────────────────────────────────
const FRICTION_MAP = {
  returns_hover:  'returns_doubt',
  price_hover:    'price_doubt',
  tab_switch:     'comparison_shopping',
  form_error:     'form_friction',
  payment_stall:  'payment_doubt',
  size_confusion: 'size_confusion',
};

// Registered callbacks for Agent 2
const alertCallbacks = [];

/** Agent 2 registers here at startup to receive high-risk alerts */
function onHighRisk(callback) {
  alertCallbacks.push(callback);
}

/**
 * Main entry point — called by server.js on every WebSocket event.
 *
 * @param {string} tenantId   - UUID of tenant
 * @param {string} sessionId  - UUID of this session
 * @param {string} eventType  - Validated event type string
 * @param {object} eventData  - Payload: { cartValue, cartItems, ... }
 */
function processEvent(tenantId, sessionId, eventType, eventData) {
  // ── Validate inputs ────────────────────────────────────────────
  if (!tenantId || !sessionId) return;

  const safeEventType = sanitizeEventType(eventType);
  if (!safeEventType) {
    console.warn(`[Agent 1] Rejected unknown event type: "${eventType}"`);
    return;
  }

  const cacheKey = `${tenantId}:${sessionId}`;

  // ── Load or create session state ──────────────────────────────
  let session = sessionCache.get(cacheKey) || {
    riskScore:         0,
    frictionPoints:    [],
    cartValue:         0,
    cartItems:         [],
    interventionFired: false,
    idleCount:         0,
  };

  // ── Update cart data ──────────────────────────────────────────
  if (eventData) {
    if (eventData.cartValue != null) {
      session.cartValue = sanitizeCartValue(eventData.cartValue);
    }
    if (Array.isArray(eventData.cartItems)) {
      session.cartItems = eventData.cartItems;
    }
  }

  // ── Score the event ───────────────────────────────────────────
  const weight = WEIGHTS[safeEventType] ?? 5;
  session.riskScore = Math.min(100, Math.max(0, session.riskScore + weight));

  // Idle bonus: repeated idle signals stronger hesitation
  if (safeEventType === 'idle') {
    session.idleCount = (session.idleCount || 0) + 1;
    if (session.idleCount > IDLE_BONUS_AFTER) {
      session.riskScore = Math.min(100, session.riskScore + IDLE_BONUS_PTS);
    }
  }

  // ── Detect friction type ──────────────────────────────────────
  const friction = FRICTION_MAP[safeEventType];
  if (friction && !session.frictionPoints.includes(friction)) {
    session.frictionPoints.push(friction);
  }

  // ── Persist back to cache ─────────────────────────────────────
  sessionCache.set(cacheKey, session);

  if (process.env.NODE_ENV === 'development') {
    console.log(`[Agent 1] ${safeEventType} | score=${session.riskScore} | session=${sessionId.slice(0, 8)}`);
  }

  // ── Fire alert if threshold crossed — once per session ────────
  if (session.riskScore >= RISK_THRESHOLD && !session.interventionFired) {
    session.interventionFired = true;
    sessionCache.set(cacheKey, session);

    const alert = {
      tenantId,
      sessionId,
      riskScore:      session.riskScore,
      frictionPoints: [...session.frictionPoints],
      cartValue:      session.cartValue,
      cartItems:      [...session.cartItems],
    };

    console.log(`[Agent 1] 🚨 Alert | score=${session.riskScore} | friction=${session.frictionPoints[0] || 'none'} | session=${sessionId.slice(0, 8)}`);
    alertCallbacks.forEach(cb => {
      try { cb(alert); } catch (e) { console.error('[Agent 1] Alert callback error:', e.message); }
    });
  }
}

/** Mark session abandoned (called after WebSocket disconnect + delay) */
function markAbandoned(tenantId, sessionId) {
  const key = `${tenantId}:${sessionId}`;
  const session = sessionCache.get(key);
  if (session) {
    session.status = 'abandoned';
    sessionCache.set(key, session);
  }
}

/** Get current session state (used by server.js for context) */
function getSession(tenantId, sessionId) {
  return sessionCache.get(`${tenantId}:${sessionId}`) || null;
}

/** Expose event types for testing and validation */
function getAllowedEventTypes() {
  return Object.keys(WEIGHTS);
}

module.exports = { onHighRisk, processEvent, markAbandoned, getSession, getAllowedEventTypes };
