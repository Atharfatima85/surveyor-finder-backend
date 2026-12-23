'use strict';

const store = require('../store');
const { AppError } = require('./errors');
const { verifyAccessToken } = require('../services/sessions');

/** Loads the signed-in person. The session is checked on every request, so sign-out and disabling work at once. */
async function requireAuth(req, res, next) {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  const session = scheme === 'Bearer' && token ? verifyAccessToken(token) : null;
  const user = session && await store.sessionUser(session.userId, session.familyId);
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
