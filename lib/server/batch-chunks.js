'use strict';

// batch-partial-commit (maintainer, 2026-11-28), the PostgreSQL ports' planBatch: an API v1
// (or in-process) entries or treatments array is written in chunks, each its
// own transaction under a per-transaction deadline (lib/storage/
// batch-deadline.js), committed in ascending time order. Share catch-up and
// LibreLinkUp send newest first, and a connector resumes from the newest
// stored row (lib/tenant-connector/frame.js), so a chunk that fails never
// leaves a gap below a committed one. A failure after a chunk committed is
// answered STORAGE_COMMIT_UNKNOWN (decision commit-unknown-503): the resend is
// matched by each collection's resend keys. A device-status array stays one
// transaction (not chunked here).
//
// Values, read-derived from lane T2's retained measurement at 1,000 tenants
// (HANDOFF-lane-t2-20261127, core 6449ddb4c; no new run): a 288-entry v1
// batch transaction ran about 38 s, one statement per document (about three
// per entry), so about 130 ms per document on that shared node; 59 of 62 api
// 503s were the 1 s per-statement deadline inside such batches, at least two
// of them missed outside PostgreSQL (an api process stall). CHUNK_SIZE 50 is
// about 6.6 s of work per transaction at that rate; DEADLINE_MS 15000 is about
// 2.3 times that, and absorbs stalls of several seconds. Both are planning
// values for the 3k run to report on, not measured optima.
const CHUNK_SIZE = 50;
const DEADLINE_MS = 15000;

function timeOf (value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value !== '') {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

// The times a document can be keyed by (entries: date, sysTime, dateString;
// treatments: created_at, mills).
function timesOf (doc, collection) {
  const fields = collection === 'entries' ? ['date', 'sysTime', 'dateString'] : ['created_at', 'mills'];
  return fields.map(field => timeOf(doc[field])).filter(ms => ms !== undefined);
}

function idTokens (doc) {
  const tokens = [];
  const id = doc._id;
  if (id !== undefined && id !== null && id !== '') {
    tokens.push('_id:' + (typeof id === 'object' && typeof id.toHexString === 'function' ? id.toHexString() : String(id)).toLowerCase());
  }
  for (const field of ['identifier', 'syncIdentifier', 'id', 'uuid', 'NSCLIENT_ID']) {
    if (typeof doc[field] === 'string' && doc[field] !== '') tokens.push(field + ':' + doc[field]);
  }
  return tokens;
}

/**
 * The chunks of a batch, as arrays of indexes into `docs`: documents that
 * share an `_id`, a client or API v3 identity, or any time value are in one
 * group, so no resend or in-batch key spans a cut; groups go in ascending
 * order of their earliest time (a group with no time last, in sent order);
 * a chunk takes whole groups until it holds at least `size` documents. Within
 * a chunk, documents keep their sent order.
 */
function chunksOf (docs, collection, size = CHUNK_SIZE) {
  const parent = docs.map((doc, index) => index);
  const find = i => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const owner = new Map();
  docs.forEach((doc, index) => {
    const tokens = idTokens(doc).concat(timesOf(doc, collection).map(ms => 't:' + ms));
    for (const token of tokens) {
      if (owner.has(token)) {
        const a = find(owner.get(token)), b = find(index);
        if (a !== b) parent[Math.max(a, b)] = Math.min(a, b);
      } else owner.set(token, index);
    }
  });
  const groups = new Map();
  docs.forEach((doc, index) => {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, { first: index, earliest: Infinity, members: [] });
    const group = groups.get(root);
    group.members.push(index);
    for (const ms of timesOf(doc, collection)) group.earliest = Math.min(group.earliest, ms);
  });
  const ordered = [...groups.values()].sort((a, b) => a.earliest - b.earliest || a.first - b.first);
  const chunks = [];
  let current = [];
  for (const group of ordered) {
    current.push(...group.members);
    if (current.length >= size) { chunks.push(current.sort((a, b) => a - b)); current = []; }
  }
  if (current.length) chunks.push(current.sort((a, b) => a - b));
  return chunks;
}

/**
 * The intent step with this backend's planBatch (lib/storage/ports.js): an
 * array of more than one is planned and written in chunks; a single document
 * is one write.
 * @param {Object} step the collection's v1 write step
 * @param {string} collection 'entries' or 'treatments'
 */
function chunked (step, collection) {
  const batched = Object.assign({ }, step, {
    planBatch (docs, intentOf) {
      if (docs.length > 1) return { docs, write: plan(() => batched, docs, collection, intentOf).write };
      const planned = batched.plan(intentOf(docs));
      return { docs: planned.docs, write: () => batched.write(planned) };
    }
  });
  return batched;
}

function commitUnknown (cause, committed) {
  return Object.assign(new Error('Batch chunk failed after ' + committed + ' chunk(s) committed; the batch is partly stored', { cause }),
    { code: 'STORAGE_COMMIT_UNKNOWN', retryAfter: 1, phase: 'statement' });
}

/**
 * Plan every chunk now (synchronously, so a planning error refuses the whole
 * batch before any write), then write them in order, each under the batch
 * deadline. Answers { items, readBackError } with one item per document at
 * its own index, as one write of the whole batch answers.
 * @param {Function} step the collection's write step accessor (step())
 * @param {Object[]} docs the documents, written in place
 * @param {string} collection 'entries' or 'treatments'
 * @param {Function} intentOf (chunkDocs) => the intent to plan
 */
function plan (step, docs, collection, intentOf) {
  const chunks = chunksOf(docs, collection);
  const plans = chunks.map(indexes => step().plan(intentOf(indexes.map(index => docs[index]))));
  return {
    chunks,
    async write () {
      const items = new Array(docs.length);
      let readBackError, committed = 0;
      for (let k = 0; k < chunks.length; k++) {
        let result;
        try {
          result = await require('../storage/batch-deadline').run(DEADLINE_MS, () => step().write(plans[k]));
        } catch (error) {
          if (committed > 0) throw commitUnknown(error, committed);
          throw error;
        }
        committed += 1;
        if (result.readBackError !== undefined && readBackError === undefined) readBackError = result.readBackError;
        for (const item of result.items) {
          const index = chunks[k][item.index];
          items[index] = Object.assign({}, item, { index });
        }
      }
      return readBackError === undefined ? { items } : { items, readBackError };
    }
  };
}

module.exports = { CHUNK_SIZE, DEADLINE_MS, chunksOf, chunked, plan };
