'use strict';

const crypto = require('crypto');
const db = require('../db/pool');
const { inBackground } = require('../services/background');

/** Keeps the counters of one limiter in the database, for hosts that run several instances of the app (Vercel). */
class DatabaseStore {
  constructor(name) {
    this.name = name;
    this.localKeys = false;
  }

  init({ windowMs }) {
    this.seconds = Math.ceil(windowMs / 1000);
  }

  // Hashed, so the table holds no network or e-mail addresses.
  id(key) {
    return crypto.createHash('sha256').update(`${this.name}|${key}`).digest('hex');
  }

  async increment(key) {
    const id = this.id(key);
    await db.query(
      `INSERT INTO rate_limits (id, hits, resets_at) VALUES (?, 1, DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE
         hits = IF(resets_at <= UTC_TIMESTAMP(), 1, hits + 1),
         resets_at = IF(resets_at <= UTC_TIMESTAMP(), VALUES(resets_at), resets_at)`,
      [id, this.seconds]
    );
    const [row] = await db.query('SELECT hits, TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), resets_at) AS seconds FROM rate_limits WHERE id = ?', [id]);
    return { totalHits: Number(row?.hits ?? 1), resetTime: new Date(Date.now() + Number(row?.seconds ?? this.seconds) * 1000) };
  }

  // Called after the answer was sent.
  async decrement(key) {
    const done = db.query('UPDATE rate_limits SET hits = hits - 1 WHERE id = ? AND hits > 0', [this.id(key)])
      .catch((error) => console.error(`[rate-limit] ${error.message}`));
    inBackground(done);
    await done;
  }

  async resetKey(key) {
    await db.query('DELETE FROM rate_limits WHERE id = ?', [this.id(key)]);
  }
}

module.exports = { DatabaseStore };
