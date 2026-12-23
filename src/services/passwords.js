'use strict';

const bcrypt = require('bcryptjs');
const { z } = require('zod');

const ROUNDS = 12;
// Compared when the account does not exist, so the answer takes equally long.
const DUMMY_HASH = bcrypt.hashSync('no-such-account', ROUNDS);

const newPassword = z.string()
  .min(8, 'Use at least 8 characters.')
  .refine((value) => Buffer.byteLength(value) <= 72, 'Use at most 72 characters.')
  .refine((value) => /\p{L}/u.test(value) && /\d/.test(value), 'Use at least one letter and one number.');
const currentPassword = z.string().min(1, 'Enter your password.').max(200);

module.exports = {
  newPassword,
  currentPassword,
  hashPassword: (password) => bcrypt.hash(password, ROUNDS),
  verifyPassword: async (password, hash) => (await bcrypt.compare(password, hash || DUMMY_HASH)) && Boolean(hash),
};
