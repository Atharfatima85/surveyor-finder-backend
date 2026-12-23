'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const store = require('../store');
const { getConfig } = require('../config/env');
const { AppError } = require('../middleware/errors');

// Two tabs, or a retry after a lost answer, may present the same refresh token almost together.
const REUSE_GRACE_SECONDS = 30;

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function signAccessToken(userId, familyId) {
  const { jwtSecret, accessMinutes } = getConfig().auth;
  return jwt.sign({ typ: 'access', fam: familyId }, jwtSecret, { algorithm: 'HS256', subject: String(userId), expiresIn: accessMinutes * 60 });
}

function verifyAccessToken(token) {
  try {
    const payload = jwt.verify(token, getConfig().auth.jwtSecret, { algorithms: ['HS256'] });
    return payload.typ === 'access' ? { userId: payload.sub, familyId: payload.fam } : null;
  } catch {
    return null;
  }
}

async function issue(tx, userId, familyId) {
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  await tx.addToken(userId, familyId, sha256(refreshToken), getConfig().auth.refreshDays);
  return { accessToken: signAccessToken(userId, familyId), refreshToken };
}

const createSession = (userId, tx = store) => issue(tx, userId, crypto.randomUUID());

/** Swaps a refresh token for a new one. An old token that comes back later was copied, so its whole family ends. */
async function rotateSession(token) {
  const session = token && await store.transaction(async (tx) => {
    const row = await tx.lockToken(sha256(token));
    if (!row || row.revoked_at || row.expired || row.status !== 'active') return null;
    if (row.used_at && row.used_seconds > REUSE_GRACE_SECONDS) {
      await tx.revokeFamily(row.family_id);
      return null;
    }
    await tx.markTokenUsed(row.id);
    return { userId: row.user_id, ...(await issue(tx, row.user_id, row.family_id)) };
  });
  if (!session) throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
  return session;
}

async function revokeByToken(token) {
  if (!token) return;
  await store.transaction(async (tx) => { // retried when a refresh of the same session gets in the way
    const row = await tx.lockToken(sha256(token));
    if (row) await tx.revokeFamily(row.family_id);
  });
}

module.exports = { createSession, rotateSession, revokeByToken, verifyAccessToken };
