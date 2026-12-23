'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db/pool');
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

async function issue(run, userId, familyId) {
  const refreshToken = crypto.randomBytes(48).toString('base64url');
  await run(
    'INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? DAY))',
    [userId, familyId, sha256(refreshToken), getConfig().auth.refreshDays]
  );
  return { accessToken: signAccessToken(userId, familyId), refreshToken };
}

const createSession = (userId, run = db.query) => issue(run, userId, crypto.randomUUID());

/** Swaps a refresh token for a new one. An old token that comes back later was copied, so its whole family ends. */
async function rotateSession(token) {
  const session = token && await db.transaction(async (run) => {
    const [row] = await run(
      `SELECT t.id, t.user_id, t.family_id, t.revoked_at, t.used_at,
              t.expires_at < UTC_TIMESTAMP() AS expired,
              TIMESTAMPDIFF(SECOND, t.used_at, UTC_TIMESTAMP()) AS used_seconds, u.status
       FROM refresh_tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_hash = ? FOR UPDATE`,
      [sha256(token)]
    );
    if (!row || row.revoked_at || Number(row.expired) || row.status !== 'active') return null;
    if (row.used_at && Number(row.used_seconds) > REUSE_GRACE_SECONDS) {
      await run('UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE family_id = ? AND revoked_at IS NULL', [row.family_id]);
      return null;
    }
    await run('UPDATE refresh_tokens SET used_at = COALESCE(used_at, UTC_TIMESTAMP()) WHERE id = ?', [row.id]);
    return { userId: row.user_id, ...(await issue(run, row.user_id, row.family_id)) };
  });
  if (!session) throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
  return session;
}

async function revokeByToken(token) {
  if (!token) return;
  await db.transaction(async (run) => { // retried when a refresh of the same session gets in the way
    const [row] = await run('SELECT family_id FROM refresh_tokens WHERE token_hash = ? FOR UPDATE', [sha256(token)]);
    if (row) await run('UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE family_id = ? AND revoked_at IS NULL', [row.family_id]);
  });
}

const revokeAll = (userId, run = db.query) =>
  run('UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL', [userId]);

module.exports = { createSession, rotateSession, revokeByToken, revokeAll, verifyAccessToken };
