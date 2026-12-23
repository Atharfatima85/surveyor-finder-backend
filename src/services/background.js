'use strict';

const { getConfig } = require('../config/env');

const running = new Set();

/** Runs work that the answer does not wait for. The promise must handle its own errors. */
function inBackground(promise) {
  running.add(promise);
  promise.finally(() => running.delete(promise));
}

async function untilDone() {
  while (running.size) await Promise.allSettled(running);
}

/** Vercel freezes a function once it has answered, so there every request stays open until the background work is done. */
function keepAlive(req, res, next) {
  if (getConfig().vercel) {
    const { waitUntil } = require('@vercel/functions');
    waitUntil(new Promise((resolve) => { res.once('close', () => resolve(untilDone())); }));
  }
  next();
}

module.exports = { inBackground, keepAlive };
