'use strict';

// Exercise Compose interpolation without starting containers or reading a site .env.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { devNull } = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');

function config (settings, envFile = devNull) {
  const env = { ...process.env };
  delete env.NS_MONGO_IMAGE;
  delete env.NS_MONGO_DATA_DIR;
  const result = spawnSync('docker', ['compose', '-f', 'docker-compose.yml', '--env-file', envFile, 'config', '--format', 'json']
    , { cwd: root, env: { ...env, ...settings }, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function checkMongo (result, image, directory) {
  assert.equal(result.status, 0, result.stderr);
  const mongo = JSON.parse(result.stdout).services.mongo;
  assert.equal(mongo.image, image);
  const data = mongo.volumes.find(volume => volume.target === '/data/db');
  assert.equal(data.type, 'bind');
  assert.equal(data.source, path.resolve(root, directory));
}

for (const settings of [{}, { NS_MONGO_IMAGE: '' }]) {
  const result = config(settings);
  assert.notEqual(result.status, 0, 'Compose must reject a missing or empty database image');
  assert.match(result.stderr, /NS_MONGO_IMAGE/);
}

checkMongo(config({ NS_MONGO_IMAGE: 'mongo:5.0.32' }), 'mongo:5.0.32', 'mongo-data');
checkMongo(config({ NS_MONGO_IMAGE: 'mongo:6.0.27', NS_MONGO_DATA_DIR: './existing' }), 'mongo:6.0.27', 'existing');
const digest = 'mongo@sha256:' + 'a'.repeat(64);
checkMongo(config({ NS_MONGO_IMAGE: digest }), digest, 'mongo-data');
checkMongo(config({}, 'docs/compose.fresh.env.example'), 'mongo:8.0.29', 'mongo-data-fresh');
console.log('Compose MongoDB image and data mount checks passed.');
