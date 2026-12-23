'use strict';

const express = require('express');
const { z } = require('zod');
const store = require('../store');
const { AppError } = require('../middleware/errors');
const { parse, validate, assertId } = require('../middleware/validate');
const surveyors = require('../services/surveyors');
const mailer = require('../services/mailer');

const router = express.Router();
const PAGE_SIZE = 20;

const PageSchema = z.object({
  q: z.string().trim().max(100).default(''),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
});

/** Reads one page: `load` gets { q, status, skip, limit } and returns { total, rows, ... }. */
async function readPage(req, load) {
  const { page, ...filters } = parse(PageSchema, req.query);
  const { total, rows, ...more } = await load({ ...filters, skip: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE });
  return { rows, info: { total, page, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), ...more } };
}

router.get('/surveyors', async (req, res) => {
  const { rows, info } = await readPage(req, store.listListings);
  res.json({ ...info, surveyors: rows.map(surveyors.toFull) });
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
  await store.setListingAvailable('id', id, req.body.isAvailable);
  const surveyor = await surveyors.findFull('id', id);
  if (!surveyor) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
  res.json({ surveyor });
});

router.delete('/surveyors/:id', async (req, res) => {
  if (!(await store.deleteListing('id', assertId(req.params.id)))) throw new AppError(404, 'NOT_FOUND', 'This listing no longer exists.');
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
  if (!(await store.decideListing(id, version, status, reason))) throw new AppError(409, 'LISTING_CHANGED', 'This listing was changed in the meantime. Check it again.');

  if (before.ownerEmail && before.status !== status) {
    mailer.sendInBackground(status === 'approved'
      ? { to: before.ownerEmail, subject: 'Your listing is live', paragraphs: [`Hello ${before.name}, your Nearest Surveyor listing is approved.`, 'People can now find you in search.'] }
      : { to: before.ownerEmail, subject: 'Your listing needs a change', paragraphs: [`Hello ${before.name}, your Nearest Surveyor listing was not approved yet.`, `Reason: ${reason}`, 'Open "My listing", make the change and save it. We will then check it again.'] });
  }
  res.json({ surveyor: await surveyors.findFull('id', id) });
});

router.get('/users', async (req, res) => {
  const { rows, info } = await readPage(req, store.listUsers);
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
  await store.transaction(async (tx) => {
    // Locks both accounts, so two administrators cannot disable each other at the same moment.
    const rows = await tx.lockUsers([id, req.user.id]);
    if (!rows.some((row) => String(row.id) === String(req.user.id) && row.status === 'active')) throw new AppError(401, 'UNAUTHENTICATED', 'Please sign in.');
    if (!rows.some((row) => String(row.id) === id)) throw new AppError(404, 'NOT_FOUND', 'This account no longer exists.');
    await tx.setUserStatus(id, req.body.status);
    if (req.body.status === 'disabled') await tx.revokeUserTokens(id);
  });
  res.json({ ok: true });
});

module.exports = router;
