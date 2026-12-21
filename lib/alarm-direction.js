'use strict';

// Use the emitted type even for a predictive alarm with an in-range reading.
// Untagged events and non-glucose plugins keep their existing group scope.
module.exports = function alarmDirection (eventName) {
  if (eventName === 'high' || eventName === 'low') return eventName;
};
