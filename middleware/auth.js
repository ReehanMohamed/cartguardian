/**
 * CartGuardian — middleware/auth.js
 * JWT verification middleware for protected API routes.
 * Token is read from HttpOnly cookie or Authorization header.
 */
'use strict';

const jwt = require('jsonwebtoken');

/**
 * requireAuth — attaches req.user or returns 401.
 * Reads token from:
 *   1. HttpOnly cookie  "cg_token"
 *   2. Authorization: Bearer <token> header
 */
function requireAuth(req, res, next) {
  const token = req.cookies?.cg_token
    || (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null);

  if (!token) {
    return res.status(401).json({ error: 'Not authenticated. Please log in.' });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = payload; // { userId, email, tenantId, role }
    next();
  } catch (err) {
    const message = err.name === 'TokenExpiredError'
      ? 'Session expired. Please log in again.'
      : 'Invalid token. Please log in.';
    return res.status(401).json({ error: message });
  }
}

/**
 * requireRole — must be used after requireAuth.
 * Usage: requireRole('admin') or requireRole(['admin','owner'])
 */
function requireRole(...roles) {
  const allowed = roles.flat();
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated.' });
    if (!allowed.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions.' });
    }
    next();
  };
}

/**
 * optionalAuth — attaches req.user if token present, never blocks.
 * Used for routes that work with or without login.
 */
function optionalAuth(req, res, next) {
  const token = req.cookies?.cg_token
    || (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null);
  if (token) {
    try {
      req.user = jwt.verify(token, process.env.JWT_SECRET);
    } catch (_) {}
  }
  next();
}

module.exports = { requireAuth, requireRole, optionalAuth };
