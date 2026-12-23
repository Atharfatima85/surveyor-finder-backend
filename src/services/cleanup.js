'use strict';

const db = require('../db/pool');

const EVERY_HOURS = 6;

/** Removes expired sessions, codes and rate limits, and sign-ups whose e-mail address was never confirmed. */
async function cleanUp() {
  await db.query('DELETE FROM refresh_tokens WHERE expires_at < UTC_TIMESTAMP()');
  await db.query('DELETE FROM email_codes WHERE created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)');
  await db.query('DELETE FROM rate_limits WHERE resets_at < UTC_TIMESTAMP()');
  await db.query('DELETE FROM users WHERE email_verified_at IS NULL AND updated_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 7 DAY)');
}

function startCleanup() {
  const run = () => cleanUp().catch((error) => console.error(`[cleanup] ${error.message}`));
  run();
  setInterval(run, EVERY_HOURS * 60 * 60 * 1000).unref();
}

module.exports = { cleanUp, startCleanup };
