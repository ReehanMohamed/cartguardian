/**
 * CartGuardian — db/index.js
 * PostgreSQL connection pool.
 * All config from environment — no hardcoded credentials.
 */

'use strict';

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME     || 'cartguardian',
  user:     process.env.DB_USER     || 'postgres',
  password: process.env.DB_PASSWORD || '',
  max:      parseInt(process.env.DB_POOL_MAX || '20'),
  idleTimeoutMillis:    30000,
  connectionTimeoutMillis: 5000,
});

pool.on('error', (err) => {
  console.error('[DB] Unexpected pool error:', err.message);
});

/**
 * Run a parameterized query.
 * Always use $1, $2 placeholders — never string concat.
 */
async function query(text, params) {
  const start = Date.now();
  try {
    const result = await pool.query(text, params);
    const duration = Date.now() - start;
    if (process.env.NODE_ENV === 'development' && duration > 500) {
      console.warn(`[DB] Slow query (${duration}ms):`, text.slice(0, 80));
    }
    return result;
  } catch (err) {
    console.error('[DB] Query error:', err.message, '| Query:', text.slice(0, 80));
    throw err;
  }
}

/** Test the connection on startup */
async function connect() {
  const client = await pool.connect();
  client.release();
  console.log(`[DB] Connected to PostgreSQL at ${process.env.DB_HOST || 'localhost'}:${process.env.DB_PORT || 5432}/${process.env.DB_NAME || 'cartguardian'}`);
}

module.exports = { query, connect, pool };
