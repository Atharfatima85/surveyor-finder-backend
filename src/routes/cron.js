'use strict';

const crypto = require('crypto');
const express = require('express');
const { getConfig } = require('../config/env');
const { AppError } = require('../middleware/errors');
const { cleanUp } = require('../services/cleanup');

const router = express.Router();
const digest = (value) => crypto.createHash('sha256').update(value).digest();

// Vercel calls this once a day (vercel.json). A normal server cleans up by itself and has no CRON_SECRET.
router.get('/cleanup', async (req, res) => {
  const { cronSecret } = getConfig();
  if (!cronSecret || !crypto.timingSafeEqual(digest(req.get('authorization') || ''), digest(`Bearer ${cronSecret}`))) {
    throw new AppError(401, 'UNAUTHORIZED', 'This address is not public.');
  }
  await cleanUp();
  res.json({ ok: true });
});

module.exports = router;
