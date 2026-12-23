'use strict';

/** Every API error has the shape { error: { code, message, details? } }. */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function sendError(res, status, code, message, details) {
  res.status(status).json({ error: { code, message, ...(details === undefined ? {} : { details }) } });
}

function apiNotFound(req, res) {
  sendError(res, 404, 'NOT_FOUND', 'This address does not exist.');
}

// Express recognises error handlers by their four arguments.
function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof AppError) return sendError(res, error.status, error.code, error.message, error.details);
  if (error.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'The request is not valid JSON.');
  if (error.type === 'entity.too.large') return sendError(res, 413, 'TOO_LARGE', 'The request is too large.');
  if (error.status >= 400 && error.status < 500) return sendError(res, error.status, 'BAD_REQUEST', 'The request could not be read.');
  console.error(`[api] ${req.method} ${req.path}:`, error);
  return sendError(res, 500, 'INTERNAL_ERROR', 'Something went wrong on our side. Please try again.');
}

module.exports = { AppError, sendError, apiNotFound, errorHandler };
