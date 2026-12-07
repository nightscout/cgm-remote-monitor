'use strict';

// Bounded operator errors: the code and message are safe to print (lib/cli/commands/migrate.js).
class MigrationError extends Error {
  constructor (code, message) {
    super(message);
    this.code = code;
  }
}

module.exports = { MigrationError };
