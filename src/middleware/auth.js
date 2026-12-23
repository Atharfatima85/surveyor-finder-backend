'use strict';

const db = require('../db/pool');
const { AppError } = require('./errors');
const { verifyAccessToken } = require('../services/sessions');

/** Loads the signed-in person. The session is checked on every request, so sign-out and disabling work at once. */
async function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  const session = scheme === 'Bearer' && token ? verifyAccessToken(token) : null;
  const [user] = session
    ? await db.query(
      `SELECT u.* FROM users u
       WHERE u.id = ? AND u.status = 'active' AND u.email_verified_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM refresh_tokens t WHERE t.family_id = ? AND t.user_id = u.id AND t.revoked_at IS NULL)`,
      [session.userId, session.familyId]
    )
    : [];
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in.');
  req.user = user;
  req.familyId = session.familyId;
  next();
}

function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') throw new AppError(403, 'FORBIDDEN', 'Only administrators can do this.');
  next();
}

module.exports = { requireAuth, requireAdmin };
