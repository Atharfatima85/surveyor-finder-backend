'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('../db/pool');
const { getConfig } = require('../config/env');
const { AppError } = require('../middleware/errors');

const TTL_MINUTES = 15;
const MAX_ATTEMPTS = 5;
const MAX_PER_HOUR = 5;
const RESEND_SECONDS = 60;

const hmac = (value) => crypto.createHmac('sha256', getConfig().auth.jwtSecret).update(value).digest('hex');
const codeHash = (userId, purpose, code) => hmac(`${purpose}:${userId}:${code}`);

/** Creates a new code and makes older ones useless. Throws 429 when codes are asked for too often. */
async function createCode(userId, purpose) {
  return db.transaction(async (run) => {
    await run('SELECT id FROM users WHERE id = ? FOR UPDATE', [userId]); // parallel requests count one after another
    const [recent] = await run(
      `SELECT COUNT(*) AS total, MIN(TIMESTAMPDIFF(SECOND, created_at, UTC_TIMESTAMP())) AS newest
       FROM email_codes WHERE user_id = ? AND purpose = ? AND created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 HOUR)`,
      [userId, purpose]
    );
    if (Number(recent.total) >= MAX_PER_HOUR) throw new AppError(429, 'TOO_MANY_CODES', 'Too many codes were sent. Please try again in an hour.');
    if (Number(recent.total) && Number(recent.newest) < RESEND_SECONDS) {
      throw new AppError(429, 'CODE_JUST_SENT', 'A code was just sent. Please wait a minute before asking for another one.');
    }
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await run('UPDATE email_codes SET used_at = UTC_TIMESTAMP() WHERE user_id = ? AND purpose = ? AND used_at IS NULL', [userId, purpose]);
    await run(
      'INSERT INTO email_codes (user_id, purpose, code_hash, expires_at) VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MINUTE))',
      [userId, purpose, codeHash(userId, purpose, code), TTL_MINUTES]
    );
    return code;
  });
}

/** Checks a code inside the caller's transaction. Wrong tries are counted, so the caller must commit when this returns false. */
async function consumeCode(run, userId, purpose, code) {
  const [row] = await run(
    `SELECT id, code_hash FROM email_codes
     WHERE user_id = ? AND purpose = ? AND used_at IS NULL AND attempts < ? AND expires_at > UTC_TIMESTAMP()
     ORDER BY id DESC LIMIT 1 FOR UPDATE`,
    [userId, purpose, MAX_ATTEMPTS]
  );
  if (!row) return false;
  const matches = crypto.timingSafeEqual(Buffer.from(row.code_hash), Buffer.from(codeHash(userId, purpose, code)));
  await run(matches ? 'UPDATE email_codes SET used_at = UTC_TIMESTAMP() WHERE id = ?' : 'UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?', [row.id]);
  return matches;
}

/**
 * Proves that the person entering the code is the one who chose the current password. Without it somebody could
 * sign up with another person's address and have the real owner confirm the stranger's password.
 */
const passwordMark = (user) => hmac(`mark:${user.password_hash}`).slice(0, 32);

const createVerificationToken = (user) =>
  jwt.sign({ typ: 'verify', mark: passwordMark(user) }, getConfig().auth.jwtSecret, { algorithm: 'HS256', subject: String(user.id), expiresIn: '1d' });

async function userFromVerificationToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, getConfig().auth.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    payload = {};
  }
  const [user] = payload.typ === 'verify' ? await db.query("SELECT * FROM users WHERE id = ? AND status = 'active'", [payload.sub]) : [];
  if (!user || passwordMark(user) !== payload.mark) {
    throw new AppError(400, 'VERIFICATION_EXPIRED', 'This confirmation has expired. Please sign in to get a new code.');
  }
  return user;
}

module.exports = { TTL_MINUTES, createCode, consumeCode, createVerificationToken, userFromVerificationToken };
