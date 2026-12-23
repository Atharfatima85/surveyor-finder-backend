'use strict';

const express = require('express');
const { z } = require('zod');
const db = require('../db/pool');
const { AppError } = require('../middleware/errors');
const { validate } = require('../middleware/validate');
const { limiter } = require('../middleware/rate-limit');
const surveyors = require('../services/surveyors');

/** The signed-in person's own surveyor listing (at most one). */
const router = express.Router();
const writes = limiter({ minutes: 15, max: 30, key: (req) => `user:${req.user.id}` });

const noListing = () => new AppError(404, 'NO_LISTING', 'You do not have a listing yet.');

router.get('/', async (req, res) => {
  res.json({ listing: await surveyors.findFull('owner', req.user.id) });
});

router.put('/', writes, validate(surveyors.SurveyorSchema), async (req, res) => {
  const current = await surveyors.findFull('owner', req.user.id);
  if (current) await surveyors.update(current.id, req.body, { byOwner: true });
  else await surveyors.create(req.body, { userId: req.user.id, status: 'pending' });
  res.status(current ? 200 : 201).json({ listing: await surveyors.findFull('owner', req.user.id) });
});

router.patch('/availability', writes, validate(z.object({ isAvailable: z.boolean() })), async (req, res) => {
  await db.query('UPDATE surveyors SET is_available = ? WHERE user_id = ?', [req.body.isAvailable ? 1 : 0, req.user.id]);
  const listing = await surveyors.findFull('owner', req.user.id);
  if (!listing) throw noListing();
  res.json({ listing });
});

router.delete('/', writes, async (req, res) => {
  const result = await db.query('DELETE FROM surveyors WHERE user_id = ?', [req.user.id]);
  if (!result.affectedRows) throw noListing();
  res.json({ ok: true });
});

module.exports = router;
