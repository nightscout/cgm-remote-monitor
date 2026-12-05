'use strict';

// Explicit native-selection source construction, after the JSON census has
// admitted every baseline family. The lifecycle control catalogue comes only from
// native-selection.js (legacy-topology-retirement retired the pool and fixed builders).
const { isDeepStrictEqual } = require('node:util');
function compose (catalogues, { nativeSelection, notificationBindings = [] }) {
  const selected=require('../tenant-lifecycle/native-selection').validate(nativeSelection),b=selected.binding;
  if(!Array.isArray(catalogues)||!Array.isArray(notificationBindings))throw new TypeError('LIFECYCLE_NATIVE_SELECTION_INVALID');
  require('../tenant-lifecycle/native-selection').notificationBindings(notificationBindings,selected);
  const checkpoint=catalogues.filter(entry=>entry.namespace===b.namespace),lifecycle=catalogues.filter(entry=>entry.namespace===b.lifecycleNamespace);
  if(checkpoint.length!==1||!['checkpoint','evaluator_checkpoint'].includes(checkpoint[0].kind)&&checkpoint[0].instanceOf!=='checkpoint'||checkpoint[0].tables.join(',')!=='tenant_consumer_checkpoint'||!isDeepStrictEqual(checkpoint[0].catalogue,require('../../migrations/candidates/postgres-evaluator-work-v2.json'))||lifecycle.length!==1||lifecycle[0].kind!=='lifecycle')throw new TypeError('LIFECYCLE_NATIVE_SELECTION_INVALID');
  if(notificationBindings.some(value=>!value||Object.keys(value).sort().join(',')!=='consumer,namespace'||typeof value.consumer!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(value.consumer))||new Set(notificationBindings.map(value=>value.namespace)).size!==notificationBindings.length||catalogues.some(entry=>entry.kind==='notification_outbox'&&!notificationBindings.some(value=>value.namespace===entry.namespace)))throw new TypeError('LIFECYCLE_NATIVE_SELECTION_INVALID');
  const control=require('../tenant-lifecycle/native-selection').catalogue(selected);
  return catalogues.map(entry=>entry===lifecycle[0]?{...entry,catalogue:control,tables:require('../migrations/catalogue').validateCatalogue(control).flatMap(migration=>migration.up.map(sql=>/^CREATE TABLE ([a-z][a-z0-9_]+) \(/.exec(sql)).filter(Boolean).map(match=>match[1])),sourceConstruction:'lib/tenant-lifecycle/native-selection.js',sourceProfileDigest:selected.digest}:entry);
}
module.exports = { compose };
