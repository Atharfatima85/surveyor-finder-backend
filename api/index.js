'use strict';

// Entry point on Vercel. On a server (Hostinger VPS) the app starts with server.js instead.
const { createApp } = require('../src/app');

module.exports = createApp();
