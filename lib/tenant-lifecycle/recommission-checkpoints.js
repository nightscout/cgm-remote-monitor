'use strict';

// Current configured replay contracts, not archived checkpoint descriptors. All
// rows start empty; the selected typed row gets a fresh native bootstrap under
// the same physical maintenance DATA transaction.
const replayFactory = require('../storage/postgres-durable-replay');
const { refuse } = require('./artifact');
const { SCHEMA } = require('../migrations/postgres-check');
const genuine = new WeakSet();
function describe ({ nativeSelection, replays }) {
  const profile = require('./native-selection').validate(nativeSelection);
  if (!Array.isArray(replays) || !replays.length || replays.length > 8) throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_REQUIRED');
  const seen = new Set();
  const rows = replays.map(input => {
    if (!input || Object.keys(input).sort().join(',') !== 'consumer,domains,maxRows,pageSize,projectionVersion') throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_INVALID');
    // Construct the actual production replay contract without reading data or
    // recomputing a parallel digest. These methods cannot run during describe.
    const unavailable = () => { throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_UNEXPECTED_IO'); };
    const replay = replayFactory({ ...input, connection: { query: unavailable, snapshotTransaction: unavailable } });
    if (input.consumer.endsWith('-completed') || seen.has(input.consumer)) throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_INVALID');
    seen.add(input.consumer); return Object.freeze({ consumer: input.consumer, digest: replay.digest });
  });
  if (!seen.has(profile.binding.consumer)) throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_REQUIRED');
  const result = Object.freeze({ profile, nativeSelection, rows: Object.freeze(rows) }); genuine.add(result); return result;
}
async function provision (query, descriptor, { tenant, generation, connection, maintenanceClaim, artifactDigest }) {
  if (!genuine.has(descriptor) || typeof query !== 'function') throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_INVALID');
  await require('./maintenance-window').assertHeld(maintenanceClaim,{connection,tenant,artifactDigest});
  query=connection.query.bind(connection);
  const b=descriptor.profile.binding,rows=(await query('SELECT generation::text AS generation FROM '+SCHEMA+'.tenant_lifecycle_windows WHERE tenant_id=$1 AND phase=\'suspended\'',[tenant])).rows;
  if(rows.length!==1||rows[0].generation!==generation)throw refuse('LIFECYCLE_NATIVE_GENERATION_CHANGED');
  for (const row of descriptor.rows) {
    const inserted = await query('INSERT /* recommission-current-replay */ INTO ' + SCHEMA +
      '.tenant_consumer_checkpoint (tenant_id,consumer,contract_digest,checkpoint,projection) VALUES ($1,$2,$3,0,NULL)', [tenant, row.consumer, row.digest]);
    if (inserted.rowCount !== 1) throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_CHANGED');
  }
  const empty=Array(6).fill(null),observed=[...empty],at=Date.now();observed[4]=require('../pgstream/intake-profile').lifecycleStamp(generation,'suspended');observed[5]='1';
  const result=await query(`INSERT /* native-recommission-bootstrap */ INTO ${SCHEMA}.tenant_consumer_checkpoint (tenant_id,consumer,contract_digest,checkpoint,projection,work_version,work_observed,work_completed,work_observed_at,work_pending_at,work_enabled,work_activity_enabled,work_lifecycle_enabled) VALUES($1,$2,$3,0,$7::jsonb,2,$4,$5,$6,$8,false,false,false)`,[tenant,b.consumer+'-completed',descriptor.profile.contractDigest,observed,empty,observed.map(x=>x===null?null:String(at)),JSON.stringify([{kind:'evaluator-work-v2',output:null}]),at]);
  if(result.rowCount!==1)throw refuse('LIFECYCLE_RECOMMISSION_REPLAY_CHANGED');
}
module.exports = { describe, provision };
