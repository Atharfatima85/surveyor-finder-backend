'use strict';

const crypto = require('crypto');
const net = require('net');
const { getConfig } = require('../config/env');
const { AppError } = require('./errors');

const digest = (value) => crypto.createHash('sha256').update(value).digest();

/**
 * Sets req.clientIp, which the rate limits use. On Vercel the website passes API requests on from its own project,
 * so it sends the visitor's address along, together with a secret that both projects know.
 */
function clientIp(req, res, next) {
  const { proxySecret } = getConfig();
  const secret = req.get('x-proxy-secret');
  req.clientIp = req.ip;
  if (proxySecret && secret !== undefined) {
    if (!crypto.timingSafeEqual(digest(secret), digest(proxySecret))) {
      console.error('[proxy] wrong secret: PROXY_SECRET must be the same in the website and the backend project');
      throw new AppError(403, 'WRONG_PROXY_SECRET', 'The website is not set up correctly.');
    }
    const address = req.get('x-client-ip') || '';
    if (net.isIP(address)) req.clientIp = address;
  }
  next();
}

module.exports = { clientIp };
