'use strict';

const { port } = require('./storage-unavailable');

// The profile and food storage port: every write validates its documents
// first, so an in-process write is refused as an HTTP submission is.
// On the API v1 port (`v1`) a failure the common rules do not recognise is
// answered 500 without its text; a refused query (`queryErrors`: profile's)
// is left to the route.
const INTERNAL = Object.freeze({ status: 500, body: Object.freeze({ status: 500, message: 'Internal Server Error' }) });

module.exports = function options (step, { v1 = false, queryErrors = false } = {}) {
  const built = port(step, {
    last: v1 ? error => queryErrors && error.name === 'MongoQueryValidationError' ? null : INTERNAL : undefined,
    intentFactory: () => ({
      ...step,
      async write (intent) {
        if (intent.docs) intent.docs.forEach(doc => built.validate(doc, 'create'));
        return step.write(intent);
      }
    })
  });
  return built;
};
