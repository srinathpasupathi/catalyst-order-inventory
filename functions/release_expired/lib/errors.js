'use strict';

// An error the caller is allowed to see. Anything else becomes a plain 500.
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

module.exports = { AppError };
