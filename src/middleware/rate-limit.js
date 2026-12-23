'use strict';

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { getConfig } = require('../config/env');
const { sendError } = require('./errors');

/** Limits per IP address, or per value returned by `key`. Counters live in memory: run one process. */
function limiter({ minutes, max, key, failedOnly = false }) {
  return rateLimit({
    windowMs: minutes * 60 * 1000,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    skipSuccessfulRequests: failedOnly,
    skip: () => getConfig().env === 'test' && !process.env.TEST_RATE_LIMITS,
    keyGenerator: (req) => (key ? key(req) : ipKeyGenerator(req.ip)),
    handler: (req, res) => sendError(res, 429, 'RATE_LIMITED', 'Too many attempts. Please wait a while and try again.'),
  });
}

module.exports = { limiter };
