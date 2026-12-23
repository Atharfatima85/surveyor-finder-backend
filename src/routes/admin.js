'use strict';

const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { AppError } = require('../middleware/errors');
const { parse, validate, assertId } = require('../middleware/validate');
const surveyors = require('../services/surveyors');
const sessions = require('../services/sessions');
const mailer = require('../services/mailer');

const router = express.Router();
const PAGE_SIZE = 20;

const PageSchema = z.object({
  q: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
});

const like = (text) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

/** Runs a paged list. `from` holds only fixed SQL; every value goes through params. */
async function paged({ select, from, order, params, page }) {
  const [{ total }] = await db.query(`SELECT COUNT(*) AS total ${from}`, params);
  const rows = await db.query(`SELECT ${select} ${from} ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`, params);
  return { rows, total: Number(total), page, pages: Math.max(1, Math.ceil(Number(total) / PAGE_SIZE)) };
}

router.get('/surveyors', async (req, res) => {
  const { q, page, status } = parse(PageSchema, req.query);
  const params = [like(q), like(q), like(q)];
  let from = 'FROM surveyors s LEFT JOIN users u ON u.id = s.user_id WHERE (s.name LIKE ? OR s.postcode LIKE ? OR s.phone LIKE ?)';
  if (status) {
    from += ' AND s.status = ?';
    params.push(status);
  }
  const { rows, ...info } = await paged({ select: 's.*, u.email AS owner_email', from, order: "s.status = 'pending' DESC, s.name, s.id", params, page });
  const [{ pending }] = await db.query("SELECT COUNT(*) AS pending FROM surveyors WHERE status = 'pending'");
  res.json({ ...info, pending: Number(pending), surveyors: rows.map(surveyors.toFull) });
});

router.post('/surveyors', validate(surveyors.SurveyorSchema), async (req, res) => {
  const id = await surveyors.create(req.body, { status: 'approved' });
  res.status(201).json({ surveyor: await surveyors.findFull('id', id) });
});

router.put('/surveyors/:id', validate(surveyors.SurveyorSchema), async (req, res) => {
  const id = assertId(req.params.id);
  await surveyors.update(id, req.body, { byOwner: false });
  res.json({ surveyor: await surveyors.findFull('id', id) });
});

// Only the switch: a whole listing sent from an old list could undo what its owner changed in the meantime.
router.patch('/surveyors/:id/availability', validate(z.object({ isAvailable: z.boolean() })), async (req, res) => {
  const id = assertId(req.params.id);
  await db.query('UPDATE surveyors SET is_available = ? WHERE id = ?', [req.body.isAvailable ? 1 : 0, id]);
  const surveyor = await surveyors.findFull('id', id);
  if (!surveyor) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
  res.json({ surveyor });
});

router.delete('/surveyors/:id', async (req, res) => {
  const result = await db.query('DELETE FROM surveyors WHERE id = ?', [assertId(req.params.id)]);
  if (!result.affectedRows) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
  res.json({ ok: true });
});

const DecisionSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('approved'), version: z.number().int() }),
  z.object({ status: z.literal('rejected'), version: z.number().int(), reason: z.string().trim().min(5, 'Say what has to change.').max(500) }),
]);

router.post('/surveyors/:id/decision', validate(DecisionSchema), async (req, res) => {
  const id = assertId(req.params.id);
  const { status, version, reason = null } = req.body;
  const before = await surveyors.findFull('id', id);
  if (!before) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
  // The version makes sure the administrator decides on what they actually read.
  const result = await db.query('UPDATE surveyors SET status = ?, rejection_reason = ?, version = version + 1 WHERE id = ? AND version = ?', [status, reason, id, version]);
  if (!result.affectedRows) throw new AppError(409, 'LISTING_CHANGED', 'This listing was changed in the meantime. Check it again.');

  if (before.ownerEmail && before.status !== status) {
    mailer.sendInBackground(status === 'approved'
      ? { to: before.ownerEmail, subject: 'Your listing is live', paragraphs: [`Hello ${before.name}, your Nearest Surveyor listing is approved.`, 'People can now find you in search.'] }
      : { to: before.ownerEmail, subject: 'Your listing needs a change', paragraphs: [`Hello ${before.name}, your Nearest Surveyor listing was not approved yet.`, `Reason: ${reason}`, 'Open "My listing", make the change and save it. We will then check it again.'] });
  }
  res.json({ surveyor: await surveyors.findFull('id', id) });
});

router.get('/users', async (req, res) => {
  const { q, page } = parse(PageSchema, req.query);
  const { rows, ...info } = await paged({
    select: 'id, name, email, role, status, email_verified_at, created_at',
    from: 'FROM users WHERE (name LIKE ? OR email LIKE ?)',
    order: 'id DESC',
    params: [like(q), like(q)],
    page,
  });
  res.json({
    ...info,
    users: rows.map((row) => ({
      id: String(row.id), name: row.name, email: row.email, role: row.role, status: row.status, verified: Boolean(row.email_verified_at), createdAt: row.created_at,
    })),
  });
});

router.patch('/users/:id', validate(z.object({ status: z.enum(['active', 'disabled']) })), async (req, res) => {
  const id = assertId(req.params.id);
  if (id === String(req.user.id)) throw new AppError(409, 'OWN_ACCOUNT', 'You cannot disable your own account.');
  await db.transaction(async (run) => {
    // Locks both accounts, so two administrators cannot disable each other at the same moment.
    const rows = await run('SELECT id, status FROM users WHERE id IN (?, ?) ORDER BY id FOR UPDATE', [id, req.user.id]);
    if (!rows.some((row) => String(row.id) === String(req.user.id) && row.status === 'active')) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in.');
    if (!rows.some((row) => String(row.id) === id)) throw new AppError(404, 'NOT_FOUND', 'This account no longer exists.');
    await run('UPDATE users SET status = ? WHERE id = ?', [req.body.status, id]);
    if (req.body.status === 'disabled') await sessions.revokeAll(id, run);
  });
  res.json({ ok: true });
});

module.exports = router;
