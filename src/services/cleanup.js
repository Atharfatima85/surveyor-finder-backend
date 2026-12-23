'use strict';

const store = require('../store');

const EVERY_HOURS = 6;

function startCleanup() {
  const run = () => store.cleanUp().catch((error) => console.error(`[cleanup] ${error.message}`));
  run();
  setInterval(run, EVERY_HOURS * 60 * 60 * 1000).unref();
}

module.exports = { startCleanup };
