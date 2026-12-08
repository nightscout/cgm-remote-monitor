'use strict';


// Explicit PostgreSQL preview composition. Domain metadata has no backend imports.
const domains = require('../tenant-app/domain-catalogue');
const loaders = Object.freeze({
  entries: () => require('../tenant-app/entries'),
  treatments: () => require('../tenant-app/treatments'),
  devicestatus: () => require('../tenant-app/devicestatus'),
  profile: () => require('../tenant-app/profile'),
  food: () => require('../tenant-app/food'),
  activity: () => require('../tenant-app/activity'),
  settings: () => require('../tenant-app/settings')
});

function get (logical) {
  domains.get(logical);
  return { factory: loaders[logical]() };
}

module.exports = { get };
