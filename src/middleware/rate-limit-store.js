'use strict';

const crypto = require('crypto');
const store = require('../store');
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
    const { hits, seconds } = await store.countHit(this.id(key), this.seconds);
    return { totalHits: hits, resetTime: new Date(Date.now() + seconds * 1000) };
  }

  // Called after the answer was sent.
  async decrement(key) {
    const done = store.takeBackHit(this.id(key))
      .catch((error) => console.error(`[rate-limit] ${error.message}`));
    inBackground(done);
    await done;
  }

  async resetKey(key) {
    await store.forgetHits(this.id(key));
  }
}

module.exports = { DatabaseStore };
