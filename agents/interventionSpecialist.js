/**
 * CartGuardian — Agent 2: The Helper
 * agents/interventionSpecialist.js
 *
 * Receives high-risk alerts from Agent 1.
 * Maps friction type → intervention type.
 * Calls Ollama for AI-generated personalised message.
 * Pushes intervention card to visitor browser via WebSocket.
 *
 * All config (URLs, model, cache TTL, cart bands) from .env.
 * Guest login feature removed (no signup_barrier / promote_guest).
 */

'use strict';

const NodeCache = require('node-cache');
const { v4: uuidv4 } = require('uuid');
const { sanitizeUUID, ALLOWED_INTERVENTION_TYPES } = require('../middleware/validate');

// ── Config from environment ───────────────────────────────────────
const OLLAMA_URL      = process.env.OLLAMA_URL              || 'http://localhost:11434';
const OLLAMA_MODEL    = process.env.OLLAMA_MODEL            || 'llama3';
const OLLAMA_TIMEOUT  = parseInt(process.env.OLLAMA_TIMEOUT_SECONDS || '15') * 1000;
const AI_CACHE_TTL    = parseInt(process.env.AI_CACHE_TTL_SECONDS   || '3600');
const CART_BAND_LOW   = parseFloat(process.env.CART_BAND_LOW   || '50');
const CART_BAND_MED   = parseFloat(process.env.CART_BAND_MEDIUM || '200');
const CART_BAND_HIGH  = parseFloat(process.env.CART_BAND_HIGH  || '500');

// AI response cache — reduces redundant Ollama calls
const aiCache = new NodeCache({ stdTTL: AI_CACHE_TTL });

// Active WebSocket map: `${tenantId}:${sessionId}` → ws object
// WebSocket objects are in-process only — correct for single-instance beta.
// Replace with Redis pub/sub for multi-instance production.
const socketMap = new Map();

// ── Friction → Intervention type map ─────────────────────────────
// Guest login (signup_barrier → promote_guest) intentionally removed.
const FRICTION_TYPE_MAP = {
  returns_doubt:       'returns_badge',
  price_doubt:         'price_note',
  comparison_shopping: 'social_proof',
  form_friction:       'highlight_field',
  payment_doubt:       'trust_signals',
  size_confusion:      'size_recommendation',
  shipping_doubt:      'shipping_note',
};

// ── Fallback messages when Ollama is offline ──────────────────────
// Provide coherent defaults so the system degrades gracefully.
const FALLBACKS = {
  returns_badge:       { message: '🛡️ Free 30-day returns on everything — no questions asked.',                 offerCode: null, offerValue: 0 },
  price_note:          { message: '💰 Here\'s an exclusive offer just for you — use the code below at checkout!', offerCode: null, offerValue: 0 },
  social_proof:        { message: '🔥 You have great taste — many shoppers chose these same items today.',        offerCode: null, offerValue: 0 },
  highlight_field:     { message: '✍️ Almost there! Need help completing the form? We\'re here for you.',        offerCode: null, offerValue: 0 },
  trust_signals:       { message: '🔒 Your payment is 100% secure with bank-level encryption.',                  offerCode: null, offerValue: 0 },
  size_recommendation: { message: '📏 Not sure about sizing? Our size guide takes 30 seconds.',                  offerCode: null, offerValue: 0 },
  shipping_note:       { message: '🚚 Great news — you\'re close to qualifying for free shipping!',              offerCode: null, offerValue: 0 },
};

/** Register a WebSocket for a session (called by server.js on connect) */
function registerSocket(tenantId, sessionId, ws) {
  const key = `${tenantId}:${sessionId}`;
  socketMap.set(key, ws);
}

/** Remove socket on disconnect */
function unregisterSocket(tenantId, sessionId) {
  socketMap.delete(`${tenantId}:${sessionId}`);
}

/**
 * Main entry point — called by Agent 1 high-risk alert.
 *
 * @param {object} alert        - { tenantId, sessionId, riskScore, frictionPoints, cartValue, cartItems }
 * @param {object} tenantConfig - { brand_tone, max_discount, allow_discounts, human_review_above }
 */
async function handleAlert(alert, tenantConfig) {
  const { tenantId, sessionId, frictionPoints, cartValue, cartItems } = alert;

  // ── Step 1: Map friction to intervention type ─────────────────
  const primaryFriction  = frictionPoints[0] || 'comparison_shopping';
  let interventionType   = FRICTION_TYPE_MAP[primaryFriction] || 'social_proof';

  // Luxury / no-discount stores: never show price_note
  if (interventionType === 'price_note' && !tenantConfig.allow_discounts) {
    interventionType = 'social_proof';
  }

  // Safety: ensure type is in allowed list
  if (!ALLOWED_INTERVENTION_TYPES.has(interventionType)) {
    interventionType = 'social_proof';
  }

  console.log(`[Agent 2] type=${interventionType} | cart=$${cartValue} | session=${sessionId.slice(0, 8)}`);

  // ── Step 2: Check AI cache ────────────────────────────────────
  const cartBand = getCartBand(cartValue);
  const cacheKey = `${interventionType}:${cartBand}:${tenantConfig.brand_tone}`;
  let result     = aiCache.get(cacheKey);

  // ── Step 3: Call Ollama if cache miss ─────────────────────────
  if (result) {
    console.log(`[Agent 2] ⚡ Cache hit — key: ${cacheKey}`);
  } else {
    result = await callOllama(interventionType, cartItems, cartValue, tenantConfig);
    if (result) {
      aiCache.set(cacheKey, result);
      console.log(`[Agent 2] ✅ Ollama response cached — key: ${cacheKey}`);
    } else {
      result = buildFallback(interventionType, tenantConfig);
      console.warn(`[Agent 2] ⚠️  Ollama unavailable — using fallback`);
    }
  }

  // ── Step 4: Send to browser via WebSocket ─────────────────────
  const ws = socketMap.get(`${tenantId}:${sessionId}`);
  if (!ws || ws.readyState !== 1 /* OPEN */) {
    console.warn(`[Agent 2] No open socket for session ${sessionId.slice(0, 8)}`);
    return null;
  }

  const interventionId = uuidv4();
  const payload = {
    type:           'intervention',
    interventionId,
    action:         interventionType,
    message:        result.message,
    offerCode:      result.offerCode  || null,
    offerValue:     result.offerValue || 0,
    cartValue,
  };

  try {
    ws.send(JSON.stringify(payload));
    console.log(`[Agent 2] 📤 Sent to browser | id=${interventionId.slice(0, 8)} | session=${sessionId.slice(0, 8)}`);
  } catch (e) {
    console.error('[Agent 2] WebSocket send error:', e.message);
    return null;
  }

  return interventionId;
}

/** Call Ollama local API for AI-generated message */
async function callOllama(type, cartItems, cartValue, tenantConfig) {
  const tone        = tenantConfig.brand_tone  || 'friendly';
  const maxDiscount = tenantConfig.max_discount || 10;

  const itemList = Array.isArray(cartItems) && cartItems.length
    ? cartItems.map(i => (i.name || String(i))).slice(0, 5).join(', ')
    : 'items in cart';

  const offerCode = `SAVE${maxDiscount}`;

  const PROMPTS = {
    price_note:
      `You are a ${tone} e-commerce assistant. A customer has $${cartValue} worth of items (${itemList}) in their cart and is hesitating due to price. ` +
      `Write a warm, brief 1–2 sentence message offering ${maxDiscount}% off with code ${offerCode}. ` +
      `Respond ONLY as valid JSON with no extra text: {"message":"...","offerCode":"${offerCode}","offerValue":${maxDiscount}}`,

    returns_badge:
      `You are a ${tone} e-commerce assistant. A customer is worried about the returns policy. ` +
      `Write one reassuring 1–2 sentence message about free easy returns. ` +
      `Respond ONLY as valid JSON: {"message":"...","offerCode":null,"offerValue":0}`,

    social_proof:
      `You are a ${tone} e-commerce assistant. A customer with ${itemList} in their cart is comparison shopping. ` +
      `Write one short 1–2 sentence urgency or social proof message. ` +
      `Respond ONLY as valid JSON: {"message":"...","offerCode":null,"offerValue":0}`,

    trust_signals:
      `You are a ${tone} e-commerce assistant. A customer is hesitating at the payment step. ` +
      `Write one brief 1–2 sentence security/trust reassurance message. ` +
      `Respond ONLY as valid JSON: {"message":"...","offerCode":null,"offerValue":0}`,

    highlight_field:
      `You are a ${tone} e-commerce assistant. A customer is struggling with a checkout form. ` +
      `Write one helpful 1–2 sentence message. ` +
      `Respond ONLY as valid JSON: {"message":"...","offerCode":null,"offerValue":0}`,

    size_recommendation:
      `You are a ${tone} e-commerce assistant. A customer is unsure about sizing for ${itemList}. ` +
      `Write one helpful 1–2 sentence sizing guidance message. ` +
      `Respond ONLY as valid JSON: {"message":"...","offerCode":null,"offerValue":0}`,

    shipping_note:
      `You are a ${tone} e-commerce assistant. A customer with $${cartValue} in their cart is concerned about shipping costs. ` +
      `Write one short encouraging message about shipping. ` +
      `Respond ONLY as valid JSON: {"message":"...","offerCode":null,"offerValue":0}`,
  };

  const prompt = PROMPTS[type] || PROMPTS.social_proof;

  try {
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT);

    const res = await fetch(`${OLLAMA_URL}/api/generate`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ model: OLLAMA_MODEL, prompt, stream: false }),
      signal:  controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);

    const data = await res.json();
    const raw  = (data.response || '').trim();

    // Extract JSON block from response
    const jsonMatch = raw.match(/\{[\s\S]*?\}/);
    if (!jsonMatch) throw new Error('No JSON object in Ollama response');

    const parsed = JSON.parse(jsonMatch[0]);
    if (typeof parsed.message !== 'string' || !parsed.message.trim()) {
      throw new Error('Empty or missing message field in Ollama response');
    }

    return {
      message:    parsed.message.trim(),
      offerCode:  parsed.offerCode  || null,
      offerValue: parseFloat(parsed.offerValue) || 0,
    };

  } catch (err) {
    if (err.name === 'AbortError') {
      console.error(`[Agent 2] Ollama timed out after ${OLLAMA_TIMEOUT / 1000}s`);
    } else {
      console.error(`[Agent 2] Ollama error: ${err.message}`);
    }
    return null;
  }
}

/** Build fallback with correct offer code from tenant config */
function buildFallback(type, tenantConfig) {
  const base = FALLBACKS[type] || FALLBACKS.social_proof;
  if (type === 'price_note' && tenantConfig.allow_discounts) {
    return {
      message:   base.message,
      offerCode: `SAVE${tenantConfig.max_discount}`,
      offerValue: tenantConfig.max_discount,
    };
  }
  return { ...base };
}

/** Classify cart value into a band for cache key grouping */
function getCartBand(value) {
  if (value < CART_BAND_LOW)  return 'low';
  if (value < CART_BAND_MED)  return 'medium';
  if (value < CART_BAND_HIGH) return 'high';
  return 'premium';
}

module.exports = { handleAlert, registerSocket, unregisterSocket };
