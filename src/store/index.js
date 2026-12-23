'use strict';

const { getConfig } = require('../config/env');

/**
 * All reading and writing of data. Two databases are supported and offer the same functions:
 * MongoDB when MONGODB_URI is set (Vercel), otherwise MySQL (own server).
 * Rows look the same from both: snake_case names, the id as it is, dates as Date.
 */
module.exports = getConfig().mongoUri ? require('./mongo') : require('./mysql');
