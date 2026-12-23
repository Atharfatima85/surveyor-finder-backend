'use strict';

const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { getConfig } = require('../config/env');
const { AppError } = require('../middleware/errors');
const { validate } = require('../middleware/validate');
const { limiter } = require('../middleware/rate-limit');
const { requireAuth } = require('../middleware/auth');
const sessions = require('../services/sessions');
const codes = require('../services/email-codes');
const mailer = require('../services/mailer');
const { inBackground } = require('../services/background');
const { newPassword, currentPassword, hashPassword, verifyPassword } = require('../services/passwords');

const router = express.Router();
const COOKIE = 'sf_refresh';

const email = z.string().trim().toLowerCase().max(191).pipe(z.email('Enter a valid e-mail address.'));
const name = z.string().trim().min(2, 'Enter your name.').max(100);
const code = z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code.');
// "web" keeps the refresh token in an httpOnly cookie; "mobile" gets it in the answer and stores it securely.
const client = z.enum(['web', 'mobile']).default('web');
const verificationToken = z.string().min(1).max(1000);

const toUser = (user) => ({ id: String(user.id), name: user.name, email: user.email, role: user.role });

const cookieOptions = () => ({ httpOnly: true, secure: getConfig().production, sameSite: 'strict', path: '/api/v1/auth' });

function sendSession(res, session, clientType, extra) {
  if (clientType === 'web') {
    res.cookie(COOKIE, session.refreshToken, { ...cookieOptions(), maxAge: getConfig().auth.refreshDays * 24 * 60 * 60 * 1000 });
  }
  res.json({ ...extra, accessToken: session.accessToken, ...(clientType === 'mobile' ? { refreshToken: session.refreshToken } : {}) });
}

function cookieToken(req) {
  const cookie = (req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(`${COOKIE}=`));
  return cookie && cookie.slice(COOKIE.length + 1);
}

async function sendVerificationCode(user) {
  const value = await codes.createCode(user.id, 'verify');
  try {
    await mailer.sendMail({
      to: user.email,
      subject: 'Your Nearest Surveyor code',
      code: value,
      paragraphs: [
        `Hello ${user.name}, enter this code to confirm your e-mail address:`,
        `The code works for ${codes.TTL_MINUTES} minutes. If you did not sign up, you can ignore this e-mail.`,
      ],
    });
  } catch (error) {
    console.error(`[auth] verification e-mail failed: ${error.message}`);
    throw new AppError(502, 'MAIL_FAILED', 'We could not send the e-mail. Please try again in a minute.');
  }
}

const ipLimit = (max, minutes = 15) => limiter({ minutes, max });
const perEmail = (max, failedOnly) => limiter({ minutes: 15, max, failedOnly, key: (req) => `email:${req.body.email}` });

router.post('/signup', ipLimit(10, 60), validate(z.object({ name, email, password: newPassword })), async (req, res) => {
  const passwordHash = await hashPassword(req.body.password);
  // An address that was never confirmed belongs to nobody yet, so signing up again starts over.
  await db.query(
    `INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE
       name = IF(email_verified_at IS NULL, VALUES(name), name),
       password_hash = IF(email_verified_at IS NULL, VALUES(password_hash), password_hash)`,
    [req.body.name, req.body.email, passwordHash]
  );
  const [user] = await db.query('SELECT * FROM users WHERE email = ?', [req.body.email]);
  if (user.email_verified_at) throw new AppError(409, 'EMAIL_TAKEN', 'This e-mail address already has an account. Sign in instead.');

  let emailSent = true;
  try {
    await sendVerificationCode(user);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    emailSent = false; // the account exists; the next screen can ask for a new code
  }
  // Made from this request's own password: a parallel sign-up may have replaced the stored one already.
  const verificationToken = codes.createVerificationToken({ id: user.id, password_hash: passwordHash });
  res.status(201).json({ verificationToken, email: user.email, emailSent });
});

router.post('/verify-email', ipLimit(30), validate(z.object({ verificationToken, code, client })), async (req, res) => {
  const user = await codes.userFromVerificationToken(req.body.verificationToken);
  const session = await db.transaction(async (run) => {
    // Locks the account and makes sure the password was not replaced by another sign-up in the meantime.
    const [current] = await run('SELECT password_hash FROM users WHERE id = ? FOR UPDATE', [user.id]);
    if (!current || current.password_hash !== user.password_hash) return null;
    if (!(await codes.consumeCode(run, user.id, 'verify', req.body.code))) return null;
    await run('UPDATE users SET email_verified_at = COALESCE(email_verified_at, UTC_TIMESTAMP()), last_login_at = UTC_TIMESTAMP() WHERE id = ?', [user.id]);
    return sessions.createSession(user.id, run);
  });
  if (!session) throw new AppError(400, 'INVALID_CODE', 'This code is wrong or has expired.');
  sendSession(res, session, req.body.client, { user: toUser(user) });
});

router.post('/verify-email/resend', ipLimit(10), validate(z.object({ verificationToken })), async (req, res) => {
  const user = await codes.userFromVerificationToken(req.body.verificationToken);
  if (user.email_verified_at) throw new AppError(409, 'ALREADY_VERIFIED', 'This e-mail address is already confirmed. Please sign in.');
  await sendVerificationCode(user);
  res.json({ ok: true });
});

router.post('/login', ipLimit(50), validate(z.object({ email, password: currentPassword, client })), perEmail(10, true), async (req, res) => {
  const [user] = await db.query('SELECT * FROM users WHERE email = ?', [req.body.email]);
  if (!(await verifyPassword(req.body.password, user?.password_hash))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong e-mail address or password.');
  if (user.status !== 'active') throw new AppError(403, 'ACCOUNT_DISABLED', 'This account has been disabled. Please contact support.');
  if (!user.email_verified_at) {
    throw new AppError(403, 'EMAIL_NOT_VERIFIED', 'Confirm your e-mail address first.', { verificationToken: codes.createVerificationToken(user), email: user.email });
  }
  const session = await db.transaction(async (run) => {
    // Comparing takes a moment: no session if the password was replaced or the account disabled since.
    const result = await run("UPDATE users SET last_login_at = UTC_TIMESTAMP() WHERE id = ? AND password_hash = ? AND status = 'active'", [user.id, user.password_hash]);
    return result.affectedRows ? sessions.createSession(user.id, run) : null;
  });
  if (!session) throw new AppError(401, 'INVALID_CREDENTIALS', 'Wrong e-mail address or password.');
  sendSession(res, session, req.body.client, { user: toUser(user) });
});

const RefreshSchema = z.object({ refreshToken: z.string().max(200).optional(), client });

// The cookie's token never goes into an answer, so a script in the page cannot read it by asking as "mobile".
router.post('/refresh', ipLimit(300), validate(RefreshSchema), async (req, res) => {
  const session = await sessions.rotateSession(req.body.client === 'mobile' ? req.body.refreshToken : cookieToken(req));
  const [user] = await db.query('SELECT * FROM users WHERE id = ?', [session.userId]);
  sendSession(res, session, req.body.client, { user: toUser(user) });
});

router.post('/logout', validate(RefreshSchema), async (req, res) => {
  await sessions.revokeByToken(req.body.refreshToken || cookieToken(req));
  res.clearCookie(COOKIE, cookieOptions());
  res.json({ ok: true });
});

// Always gives the same answer, so nobody can find out who has an account.
router.post('/forgot-password', ipLimit(10), validate(z.object({ email })), (req, res) => {
  res.json({ ok: true });
  inBackground(sendResetCode(req.body.email).catch((error) => {
    if (!(error instanceof AppError)) console.error(`[auth] password reset failed: ${error.message}`);
  }));
});

async function sendResetCode(address) {
  const [user] = await db.query("SELECT * FROM users WHERE email = ? AND status = 'active'", [address]);
  if (!user) return;
  const value = await codes.createCode(user.id, 'reset');
  await mailer.sendMail({
    to: user.email,
    subject: 'Reset your Nearest Surveyor password',
    code: value,
    paragraphs: [
      `Hello ${user.name}, enter this code to choose a new password:`,
      `The code works for ${codes.TTL_MINUTES} minutes. If you did not ask for this, you can ignore this e-mail.`,
    ],
  });
}

router.post('/reset-password', ipLimit(20), validate(z.object({ email, code, password: newPassword })), async (req, res) => {
  const passwordHash = await hashPassword(req.body.password);
  const done = await db.transaction(async (run) => {
    const [user] = await run("SELECT id FROM users WHERE email = ? AND status = 'active' FOR UPDATE", [req.body.email]);
    if (!user || !(await codes.consumeCode(run, user.id, 'reset', req.body.code))) return false;
    // The code arrived by e-mail, so the address is confirmed as well.
    await run('UPDATE users SET password_hash = ?, email_verified_at = COALESCE(email_verified_at, UTC_TIMESTAMP()) WHERE id = ?', [passwordHash, user.id]);
    await sessions.revokeAll(user.id, run);
    return true;
  });
  if (!done) throw new AppError(400, 'INVALID_CODE', 'This code is wrong or has expired.');
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => res.json({ user: toUser(req.user) }));

router.patch('/me', requireAuth, validate(z.object({ name })), async (req, res) => {
  await db.query('UPDATE users SET name = ? WHERE id = ?', [req.body.name, req.user.id]);
  res.json({ user: toUser({ ...req.user, name: req.body.name }) });
});

const perUser = (max) => limiter({ minutes: 15, max, failedOnly: true, key: (req) => `user:${req.user.id}` });

async function assertPassword(req, password, path) {
  if (await verifyPassword(password, req.user.password_hash)) return;
  throw new AppError(400, 'WRONG_PASSWORD', 'The password is wrong.', [{ path, message: 'This is not your current password.' }]);
}

router.post('/change-password', requireAuth, perUser(10), validate(z.object({ currentPassword, newPassword, client })), async (req, res) => {
  await assertPassword(req, req.body.currentPassword, 'currentPassword');
  const passwordHash = await hashPassword(req.body.newPassword);
  const session = await db.transaction(async (run) => {
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [passwordHash, req.user.id]);
    await sessions.revokeAll(req.user.id, run); // every other device is signed out
    return sessions.createSession(req.user.id, run);
  });
  sendSession(res, session, req.body.client, { ok: true });
});

router.post('/delete-account', requireAuth, perUser(10), validate(z.object({ password: currentPassword })), async (req, res) => {
  await assertPassword(req, req.body.password, 'password');
  await db.transaction(async (run) => {
    if (req.user.role === 'admin') {
      const admins = await run("SELECT id FROM users WHERE role = 'admin' AND status = 'active' FOR UPDATE");
      if (admins.length < 2) throw new AppError(409, 'LAST_ADMIN', 'You are the only administrator. Make somebody else an administrator first.');
    }
    await run('DELETE FROM users WHERE id = ?', [req.user.id]); // sessions, codes and the listing go with it
  });
  res.clearCookie(COOKIE, cookieOptions());
  res.json({ ok: true });
});

module.exports = router;
