'use strict';

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { getConfig } = require('../config/env');
const { sendError } = require('./errors');
const { DatabaseStore } = require('./rate-limit-store');

let count = 0;

/** Limits per IP address, or per value returned by `key`. On Vercel the counters are in the database, elsewhere in memory: run one process there. */
function limiter({ minutes, max, key, failedOnly = false }) {
  count += 1; // the limiters are always made in the same order, so every instance gives them the same names
  return rateLimit({
    store: getConfig().vercel ? new DatabaseStore(`limit-${count}`) : undefined,
    windowMs: minutes * 60 * 1000,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: failedOnly,
    skip: () => getConfig().env === 'test' && !process.env.TEST_RATE_LIMITS,
    keyGenerator: (req) => (key ? key(req) : ipKeyGenerator(req.clientIp)),
    handler: (req, res) => sendError(res, 429, 'RATE_LIMITED', 'Too many attempts. Please wait a while and try again.'),
  });
}

module.exports = { limiter };
