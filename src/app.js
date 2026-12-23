'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const db = require('./db/pool');
const { getConfig } = require('./config/env');
const { requireAuth, requireAdmin } = require('./middleware/auth');
const { apiNotFound, errorHandler, sendError } = require('./middleware/errors');
const { parse } = require('./middleware/validate');
const { clientIp } = require('./middleware/client-ip');
const { limiter } = require('./middleware/rate-limit');
const { keepAlive } = require('./services/background');
const surveyors = require('./services/surveyors');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createApp() {
  const { production } = getConfig();
  const app = express();
  app.set('trust proxy', production ? 1 : false); // one proxy: nginx, or Vercel
  app.use(helmet({
    contentSecurityPolicy: { directives: { upgradeInsecureRequests: production ? [] : null } },
    strictTransportSecurity: production,
  }));
  app.use(compression());

  app.use(keepAlive);

  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(clientIp);
  api.use(express.json({ limit: '50kb' }));

  api.get('/health', async (req, res) => {
    try {
      await db.query('SELECT 1');
      res.json({ status: 'ok' });
    } catch (error) {
      console.error(`[health] ${error.message}`);
      sendError(res, 503, 'DATABASE_DOWN', 'The database is not reachable.');
    }
  });
  api.use('/cron', require('./routes/cron'));
  api.use('/auth', require('./routes/auth'));

  api.get('/search', requireAuth, limiter({ minutes: 1, max: 20, key: (req) => `user:${req.user.id}` }), async (req, res) => {
    res.json(await surveyors.search(parse(surveyors.SearchSchema, req.query)));
  });
  api.use('/listing', requireAuth, require('./routes/listing'));
  api.use('/admin', requireAuth, requireAdmin, require('./routes/admin'));
  api.use(apiNotFound);
  app.use('/api/v1', api);
  app.use('/api', apiNotFound);

  // The built website. Files under /assets have a hash in their name and never change.
  app.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
  app.use(express.static(PUBLIC_DIR));
  const page = path.join(PUBLIC_DIR, 'index.html');
  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || !fs.existsSync(page)) return next();
    return res.set('Cache-Control', 'no-cache').sendFile(page);
  });
  app.use(apiNotFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
