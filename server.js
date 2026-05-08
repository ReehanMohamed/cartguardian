/**
 * CartGuardian Production Server — server.js
 *
 * Wires all 4 agents, auth, tenant management, and WebSocket.
 * All config read from .env — zero hardcoded values.
 */

'use strict';

require('dotenv').config();

const express      = require('express');
const { createServer } = require('http');
const WebSocket    = require('ws');
const { Pool }     = require('pg');
const cors         = require('cors');
const cookieParser = require('cookie-parser');
const rateLimit    = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const { v4: uuidv4 } = require('uuid');
const path         = require('path');
const jwt          = require('jsonwebtoken');

// ── Agents ────────────────────────────────────────────────────────
const agent1 = require('./agents/behaviorScout');
const agent2 = require('./agents/interventionSpecialist');
const agent3 = require('./agents/recoveryOrchestrator');
const agent4 = require('./agents/analyticsEngine');

// ── Routes ────────────────────────────────────────────────────────
const authRoutes   = require('./routes/auth');
const tenantRoutes = require('./routes/tenant');
const { requireAuth } = require('./middleware/auth');

// ── Config from .env ──────────────────────────────────────────────
const PORT     = parseInt(process.env.PORT     || '3000');
const APP_HOST = process.env.APP_HOST          || 'localhost';
const APP_URL  = process.env.APP_URL           || `http://${APP_HOST}:${PORT}`;

// ── Database ──────────────────────────────────────────────────────
const db = new Pool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME     || 'cartguardian',
  user:     process.env.DB_USER     || 'postgres',
  password: process.env.DB_PASSWORD || '',
  max:      parseInt(process.env.DB_POOL_MAX || '20'),
});

db.connect()
  .then(c => { console.log('[DB] ✅ PostgreSQL connected'); c.release(); })
  .catch(err => { console.error('[DB] ❌ Connection failed:', err.message); process.exit(1); });

// ── Express ───────────────────────────────────────────────────────
const app = express();

app.set('trust proxy', 1);

app.use(cors({
  origin:      process.env.APP_URL || `http://${APP_HOST}:${PORT}`,
  credentials: true,
}));
app.use(express.json());
app.use(cookieParser());

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));
app.use('/plugin', express.static(path.join(__dirname, 'plugin')));
app.use('/test',   express.static(path.join(__dirname, 'test')));

// ── Rate Limiting ─────────────────────────────────────────────────
const apiLimiter  = rateLimit({
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS   || '60000'),
  max:      parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '120'),
  standardHeaders: true,
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max:      parseInt(process.env.AUTH_RATE_LIMIT_MAX || '10'),
  message:  { error: 'Too many attempts. Please wait 15 minutes.' },
});

app.use('/api',        apiLimiter);
app.use('/api/auth',   authLimiter);

// ── Routes ────────────────────────────────────────────────────────
app.use('/api/auth',   authRoutes(db));
app.use('/api/tenant', tenantRoutes(db, agent4));

// Health — public
app.get('/health', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0', agents: [1,2,3,4] });
});

// Public config — returns only the WS URL (no tenant ID — that comes after login)
app.get('/api/config', (req, res) => {
  res.json({ wsUrl: APP_URL.replace(/^http/, 'ws') });
});

// Conversion tracker — called by browser on purchase
app.post('/api/converted',
  requireAuth,
  body('sessionId').isString().notEmpty(),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return res.status(400).json({ error: 'sessionId required' });
    await agent4.recordRecovery(req.user.tenantId, req.body.sessionId);
    res.json({ ok: true });
  }
);

// Serve login/dashboard pages
app.get('/',          (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/mock-store',(req, res) => res.sendFile(path.join(__dirname, 'test',   'mock-store.html')));

// ── WebSocket Auth Helper ─────────────────────────────────────────
// Tracker.js sends api-key as query param: ws://host?apiKey=xxx
// Dashboard uses JWT — but tracker uses API key only.
// This keeps dashboard credentials OUT of client websites.
async function resolveWsTenant(req) {
  try {
    const url    = new URL(req.url, `http://${req.headers.host}`);
    const apiKey = url.searchParams.get('apiKey') || req.headers['x-cg-api-key'];
    if (!apiKey) return null;

    const result = await db.query(
      `SELECT id, name, brand_tone, max_discount, allow_discounts,
              human_review_above, risk_threshold, email_enabled, sms_enabled
       FROM tenants WHERE api_key = $1 AND is_active = true`,
      [apiKey.trim()]
    );
    if (!result.rows.length) return null;
    return result.rows[0]; // full tenant config row
  } catch (_) {
    return null;
  }
}

// ── HTTP + WebSocket Server ───────────────────────────────────────
const server = createServer(app);
const wss    = new WebSocket.Server({ server, path: '/' });

// session timers for abandon detection
const abandonTimers = new Map();

wss.on('connection', async (ws, req) => {
  // ── Authenticate via API key ────────────────────────────────────
  // tracker.js sends ?apiKey=xxx — we look up the tenant in DB.
  // JWT is for the dashboard only; API keys are for client websites.
  const tenantConfig = await resolveWsTenant(req);
  if (!tenantConfig) {
    ws.send(JSON.stringify({ type: 'error', message: 'Invalid API key. Check your script tag.' }));
    ws.close(4001, 'Invalid API key');
    return;
  }

  const tenantId  = tenantConfig.id;
  const sessionId = uuidv4();

  console.log(`[WS] 🔌 Connected | tenant=${tenantConfig.name} | session=${sessionId.slice(0,8)}`);

  // Register socket with Agent 2
  agent2.registerSocket(sessionId, ws);

  // Assign holdout group
  const groupType = await agent4.assignHoldoutGroup(tenantId, sessionId);

  // Create session in DB
  try {
    await db.query(
      `INSERT INTO sessions (tenant_id, session_id, status, created_at, updated_at)
       VALUES ($1, $2, 'active', NOW(), NOW()) ON CONFLICT DO NOTHING`,
      [tenantId, sessionId]
    );
  } catch (err) {
    console.error('[WS] Session insert error:', err.message);
  }

  ws.send(JSON.stringify({ type: 'session_started', sessionId, group: groupType }));

  // ── Handle incoming messages ───────────────────────────────────
  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'event' && msg.eventType) {
      const data = msg.data || {};

      // Update session cart in DB
      if (data.cartValue || data.customer_email) {
        try {
          await db.query(
            `UPDATE sessions
             SET cart_value=$1, cart_items=$2, customer_email=$3, updated_at=NOW()
             WHERE session_id=$4 AND tenant_id=$5`,
            [data.cartValue || 0, JSON.stringify(data.cartItems || []),
             data.customer_email || null, sessionId, tenantId]
          );
        } catch (err) {
          console.error('[WS] Cart update error:', err.message);
        }
      }

      // Control group: track events but don't intervene (holdout baseline)
      if (groupType === 'control') {
        agent1.processEvent(tenantId, sessionId, msg.eventType, data);
        return;
      }

      // Treatment group: full pipeline
      agent1.processEvent(tenantId, sessionId, msg.eventType, data, tenantConfig);
    }

    if (msg.type === 'converted') {
      await agent4.recordRecovery(tenantId, sessionId);
    }
  });

  // ── Handle disconnect ─────────────────────────────────────────
  ws.on('close', () => {
    agent2.unregisterSocket(sessionId);
    console.log(`[WS] 🔌 Disconnected | session=${sessionId.slice(0,8)}`);

    const timer = setTimeout(async () => {
      agent1.markAbandoned(tenantId, sessionId);
      try {
        await db.query(
          `UPDATE sessions SET status='abandoned', updated_at=NOW()
           WHERE session_id=$1 AND tenant_id=$2 AND status='active'`,
          [sessionId, tenantId]
        );
      } catch (err) {
        console.error('[WS] Abandon update error:', err.message);
      }
      abandonTimers.delete(sessionId);
    }, 2 * 60 * 1000);

    abandonTimers.set(sessionId, timer);
  });

  ws.on('error', err => console.error('[WS] Error:', err.message));
});

// ── Wire Agent 1 → Agent 2 ────────────────────────────────────────
agent1.onHighRisk(async (alert, tenantConfig) => {
  await agent2.handleAlert(alert, tenantConfig);
});

// ── Init Agents 3 & 4 ─────────────────────────────────────────────
agent3.init(db);
agent4.init(db);

// ── Start ─────────────────────────────────────────────────────────
server.listen(PORT, () => {
  console.log(`\n🛒  CartGuardian v1.0.0`);
  console.log(`    URL:       ${APP_URL}`);
  console.log(`    Login:     ${APP_URL}/`);
  console.log(`    Dashboard: ${APP_URL}/dashboard`);
  console.log(`    Health:    ${APP_URL}/health\n`);
});

module.exports = { app, server };
