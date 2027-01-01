'use strict';

// record-identity-parity: entries, treatments and device status are keyed by an
// ObjectId. A named synthetic record gets a stable one; a 24-hex name is taken as
// the ObjectId it spells.
const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');

const HEX = /^[0-9a-f]{24}$/;
const oid = name => new ObjectId(createHash('sha1').update(String(name)).digest('hex').slice(0, 24));
const hex = name => oid(name).toHexString();
const toObjectId = id => typeof id === 'string' ? (HEX.test(id) ? new ObjectId(id) : oid(id)) : id;

module.exports = { oid, hex, toObjectId };
