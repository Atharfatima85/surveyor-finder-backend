'use strict';

const store = require('../store');
const { AppError } = require('./errors');

function parse(schema, value) {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  const details = result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message }));
  throw new AppError(400, 'VALIDATION_ERROR', 'Please check the highlighted fields.', details);
}

const validate = (schema) => (req, res, next) => {
  req.body = parse(schema, req.body);
  next();
};

/** Anything that does not look like an id is "not found" and never reaches the database. */
function assertId(value) {
  if (!store.isId(value)) throw new AppError(404, 'NOT_FOUND', 'Not found.');
  return value;
}

module.exports = { parse, validate, assertId };
