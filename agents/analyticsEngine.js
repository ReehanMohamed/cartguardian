/**
 * CartGuardian — Agent 4: The Checker
 * agents/analyticsEngine.js
 *
 * Assigns holdout groups (control vs treatment).
 * Calculates true incremental lift.
 * Finds optimal minimum discount.
 * Provides dashboard stats.
 *
 * All config from environment — holdout rate, lookback days.
 */

'use strict';

// ── Config from environment ───────────────────────────────────────
const HOLDOUT_CONTROL_RATE = parseFloat(process.env.HOLDOUT_CONTROL_RATE  || '0.10');
const STATS_LOOKBACK_DAYS  = parseInt(process.env.STATS_LOOKBACK_DAYS     || '7');
// Minimum conversions required before getOptimalDiscount trusts a data point
const MIN_DATA_POINTS      = parseInt(process.env.OPTIMAL_DISCOUNT_MIN_POINTS || '5');
// Minimum conversion rate for a discount level to be considered effective
const MIN_CONVERSION_RATE  = parseFloat(process.env.OPTIMAL_DISCOUNT_MIN_RATE  || '0.15');
// Cart value window for discount comparison (±)
const DISCOUNT_CART_WINDOW = parseFloat(process.env.DISCOUNT_CART_WINDOW || '30');
// How many days of data to look back for optimal discount
const DISCOUNT_LOOKBACK    = parseInt(process.env.DISCOUNT_LOOKBACK_DAYS || '30');

let db;

function init(dbPool) {
  db = dbPool;
  console.log(`[Agent 4] ✅ Analytics engine ready | holdout=${Math.round(HOLDOUT_CONTROL_RATE * 100)}% control`);
}

/**
 * Assign visitor to control or treatment group.
 * Called on every new WebSocket connection.
 * HOLDOUT_CONTROL_RATE from .env (default 0.10 = 10% control).
 */
async function assignHoldoutGroup(tenantId, sessionId) {
  const isControl = Math.random() < HOLDOUT_CONTROL_RATE;
  const groupType = isControl ? 'control' : 'treatment';

  try {
    await db.query(
      `INSERT INTO holdout_groups (tenant_id, session_id, group_type)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, session_id) DO NOTHING`,
      [tenantId, sessionId, groupType]
    );
  } catch (err) {
    console.error('[Agent 4] Holdout insert error:', err.message);
  }

  return groupType;
}

/**
 * Returns true if session is in control group.
 * Server.js calls this before passing alerts to Agent 2.
 * Control group: no intervention (intentional baseline for lift measurement).
 */
async function isControlGroup(tenantId, sessionId) {
  try {
    const { rows } = await db.query(
      `SELECT group_type FROM holdout_groups
       WHERE tenant_id = $1 AND session_id = $2`,
      [tenantId, sessionId]
    );
    return rows.length > 0 && rows[0].group_type === 'control';
  } catch (err) {
    console.error('[Agent 4] isControlGroup error:', err.message);
    return false; // Fail open — show intervention rather than silently skip
  }
}

/** Record a conversion (visitor completed purchase) */
async function recordRecovery(tenantId, sessionId) {
  try {
    await db.query(
      `UPDATE sessions
       SET status='recovered', updated_at=NOW()
       WHERE session_id=$1 AND tenant_id=$2`,
      [sessionId, tenantId]
    );
    await db.query(
      `UPDATE holdout_groups
       SET recovered=true
       WHERE session_id=$1 AND tenant_id=$2`,
      [sessionId, tenantId]
    );
    console.log(`[Agent 4] 💰 Recovery recorded | session=${sessionId.slice(0, 8)}`);
  } catch (err) {
    console.error('[Agent 4] recordRecovery error:', err.message);
  }
}

/**
 * Dashboard stats for the tenant.
 * @param {string} tenantId
 * @param {number} days   - Lookback window (defaults to STATS_LOOKBACK_DAYS from env)
 */
async function getDashboardStats(tenantId, days) {
  const lookback = days || STATS_LOOKBACK_DAYS;

  try {
    const [summaryRes, holdoutRes, channelRes] = await Promise.all([

      // Session summary
      db.query(
        `SELECT
           COUNT(*) FILTER (WHERE status='active')    AS active_sessions,
           COUNT(*) FILTER (WHERE status='abandoned') AS abandoned_sessions,
           COUNT(*) FILTER (WHERE status='recovered') AS recovered_sessions,
           COALESCE(SUM(cart_value) FILTER (WHERE status='recovered'), 0) AS revenue_recovered
         FROM sessions
         WHERE tenant_id=$1 AND created_at > NOW() - $2 * INTERVAL '1 day'`,
        [tenantId, lookback]
      ),

      // Holdout group comparison (the true lift proof)
      db.query(
        `SELECT
           group_type,
           COUNT(*) AS total,
           COUNT(*) FILTER (WHERE recovered=true) AS recovered,
           ROUND(
             COUNT(*) FILTER (WHERE recovered=true)::decimal
             / NULLIF(COUNT(*), 0) * 100, 1
           ) AS rate
         FROM holdout_groups
         WHERE tenant_id=$1 AND created_at > NOW() - $2 * INTERVAL '1 day'
         GROUP BY group_type`,
        [tenantId, lookback]
      ),

      // Recovery channel performance
      db.query(
        `SELECT
           channel,
           COUNT(*) AS sent,
           COUNT(opened_at)    AS opened,
           COUNT(clicked_at)   AS clicked,
           COUNT(converted_at) AS converted
         FROM recovery_messages
         WHERE tenant_id=$1 AND sent_at > NOW() - $2 * INTERVAL '1 day'
         GROUP BY channel`,
        [tenantId, lookback]
      ),
    ]);

    const s         = summaryRes.rows[0] || {};
    const control   = holdoutRes.rows.find(r => r.group_type === 'control')   || { rate: '0', total: 0 };
    const treatment = holdoutRes.rows.find(r => r.group_type === 'treatment') || { rate: '0', total: 0 };
    const cRate     = parseFloat(control.rate)   || 0;
    const tRate     = parseFloat(treatment.rate) || 0;

    return {
      lookbackDays:      lookback,
      activeSessions:    parseInt(s.active_sessions)    || 0,
      abandonedSessions: parseInt(s.abandoned_sessions) || 0,
      recoveredSessions: parseInt(s.recovered_sessions) || 0,
      revenueRecovered:  parseFloat(s.revenue_recovered) || 0,
      holdout: {
        controlRate:    cRate,
        treatmentRate:  tRate,
        trueLift:       parseFloat((tRate - cRate).toFixed(1)),
        controlTotal:   parseInt(control.total)   || 0,
        treatmentTotal: parseInt(treatment.total) || 0,
      },
      channels: channelRes.rows,
    };

  } catch (err) {
    console.error('[Agent 4] getDashboardStats error:', err.message);
    return {};
  }
}

/**
 * Find the minimum discount level that converts > MIN_CONVERSION_RATE.
 * Called by Agent 2 to avoid over-discounting.
 * Returns null if insufficient data.
 */
async function getOptimalDiscount(tenantId, cartValue) {
  try {
    const { rows } = await db.query(
      `SELECT
         offer_value,
         COUNT(*) FILTER (WHERE status='converted') AS converted,
         COUNT(*)                                    AS total
       FROM interventions
       WHERE type        = 'price_note'
         AND tenant_id   = $1
         AND ABS(offer_value - $2) < $3
         AND created_at > NOW() - $4 * INTERVAL '1 day'
       GROUP BY offer_value
       ORDER BY offer_value ASC`,
      [tenantId, cartValue, DISCOUNT_CART_WINDOW, DISCOUNT_LOOKBACK]
    );

    for (const row of rows) {
      const total     = parseInt(row.total)     || 0;
      const converted = parseInt(row.converted) || 0;
      if (total >= MIN_DATA_POINTS && (converted / total) > MIN_CONVERSION_RATE) {
        console.log(`[Agent 4] Optimal discount: ${row.offer_value}% (conv rate ${(converted/total*100).toFixed(1)}%)`);
        return parseFloat(row.offer_value);
      }
    }

    return null; // Not enough data — caller uses BETA_MAX_DISCOUNT as fallback
  } catch (err) {
    console.error('[Agent 4] getOptimalDiscount error:', err.message);
    return null;
  }
}

module.exports = { init, assignHoldoutGroup, isControlGroup, recordRecovery, getDashboardStats, getOptimalDiscount };
