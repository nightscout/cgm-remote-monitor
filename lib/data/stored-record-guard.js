'use strict';

// Reading stored records without letting one record stop the process.
//
// A record in the database may hold a field of an unexpected type: written
// before every path checked it, by an older release, by a direct database
// writer, or by a path that admits it today. The loader and the computations
// that follow it (ddata, the treatment-to-curve fit, the profile, the plugins)
// read every record on every data load and on boot. A throw there used to
// stop the process, and the same record stopped it again after each restart.
//
// Three rules hold here:
//   - the sinks guard the types they read (typeof, Number.isFinite), so a
//     field of an unexpected type is read as absent;
//   - a field that cannot be read is ignored or normalised, never the record
//     that holds it: the record keeps its other fields, and its insulin,
//     carbs, rate, duration and time still count;
//   - a record is left out only when its time or its insulin or carbs cannot
//     be read, or when it still throws where records are converted or walked.
//     It is logged once by collection and _id (never its contents) and raised
//     as one admin notice. It is never fatal. When a treatment that carries
//     insulin or carbs is left out, the admin notice says insulin on board
//     and carbs on board may be incomplete (NOTICE.clinical). Nothing is
//     announced on the main display or pushed (BF-297).

// Object.prototype's methods. A stored document may hold a key with one of
// these names (BSON allows it); a value that is not a function then shadows
// the method, so String(), Number(), a template string or a call of the
// method throws on that object. No client sends such a key; a record holding
// one, at any depth, is left out of the load.
const SHADOWABLE = Object.getOwnPropertyNames(Object.prototype)
  .filter(name => name !== 'constructor' && typeof Object.prototype[name] === 'function');

// The most (collection, _id) pairs one context logs individually; further
// records are still left out and counted in the notice.
const LOGGED_LIMIT = 1000;

const NOTICE = {
  title: 'Stored records left out of the display'
  , message: 'One or more stored records hold a field of an unexpected type and could not be read. '
    + 'They are left out of the display, alarms and reports until they are corrected or removed. '
    + 'The server log names each one by collection and _id.'
  // Added to the message while a treatment that carries insulin or carbs is
  // among them: the totals shown may be too low.
  , clinical: ' A treatment carrying insulin or carbs is among them: '
    + 'insulin on board and carbs on board may be incomplete.'
};

class StoredRecordError extends TypeError {
  constructor (reason) {
    super(reason);
    this.name = 'StoredRecordError';
  }
}

function present (value) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * Whether a treatment carries an insulin or carbs amount, readable or not.
 */
function carriesAmount (treatment) {
  return !!treatment && typeof treatment === 'object' && (present(treatment.insulin) || present(treatment.carbs));
}

/**
 * Why a treatment's time or its insulin or carbs cannot be read, or null.
 * Such a treatment is left out of the load: counting it with a wrong time
 * or amount would be worse than not counting it, and the admin notice says
 * insulin on board and carbs on board may be incomplete.
 */
function unreadableClinicalField (treatment) {
  if (!treatment || typeof treatment !== 'object') return null;
  if (!readableNumber(treatment.mills)) return 'the treatment time cannot be read';
  for (const field of ['insulin', 'carbs']) {
    if (present(treatment[field]) && !readableNumber(treatment[field])) return 'the treatment ' + field + ' cannot be read';
  }
  return null;
}

// A finite number, or text that is one (the browser's careportal posts
// decimal text). Not a boolean, an object or an array.
function readableNumber (value) {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

/**
 * Ignore every key of `value` or of an object inside it that shadows an
 * Object.prototype method with something that is not a function: the key is
 * removed, so the method is the prototype's again and the rest of the object
 * reads as before. onField(path) is called with the path of each key removed
 * (key names only, never values).
 *
 * The key is removed in place from an object the record owns. An object that
 * refuses the removal (frozen, sealed or not extensible: the level evaluator
 * shares a retained source's frozen children, projection-memory-read.js
 * shareDocuments) is never written: the record is given its own shallow copy
 * of that object, and of each object on the path to it that refuses the
 * replacement, and the key is removed from the copy (BF-296). Objects without
 * such a key are not copied.
 * @returns the value to keep: `value` itself, or its own copy when `value`
 *   refused the change
 */
function ignoreShadowingKeys (value, onField, path) {
  if (value === null || typeof value !== 'object') return value;
  path = path || [];
  let kept = value;
  const writable = () => {
    if (kept === value && !Object.isExtensible(value)) kept = shallowCopy(value);
    return kept;
  };
  for (const name of SHADOWABLE) {
    if (Object.prototype.hasOwnProperty.call(value, name) && typeof value[name] !== 'function') {
      delete writable()[name];
      if (onField) onField(path.concat(name).join('.'));
    }
  }
  for (const key of Object.keys(kept)) {
    const child = kept[key];
    if (child === null || typeof child !== 'object') continue;
    const readable = ignoreShadowingKeys(child, onField, path.concat(key));
    if (readable !== child) writable()[key] = readable;
  }
  return kept;
}

// An own, writable copy of one object's own enumerable keys, with the same
// prototype; its children are the original's.
function shallowCopy (value) {
  if (Array.isArray(value)) return Array.prototype.slice.call(value);
  return Object.assign(Object.create(Object.getPrototypeOf(value)), value);
}

/**
 * The name of an own key of `value` that shadows an Object.prototype method
 * with something that is not a function, or null.
 */
function shadowedKey (value) {
  for (const name of SHADOWABLE) {
    if (Object.prototype.hasOwnProperty.call(value, name) && typeof value[name] !== 'function') return name;
  }
  return null;
}

/**
 * Throw a StoredRecordError when `value` (an object) shadows a method its
 * readers convert or call.
 */
function assertReadable (value) {
  const name = shadowedKey(value);
  if (name) throw new StoredRecordError('a stored value has a key that shadows ' + name);
}

/**
 * A number from a stored value without invoking anything on it: NaN for
 * an object, an array or a function, as for a missing value.
 */
function toNumber (value) {
  if (value === null || value === undefined) return NaN;
  if (typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol') return NaN;
  return Number(value);
}

// A refused write into a frozen or sealed object. A record decoded from the
// database is plain and writable; one that is not was handed over shared
// (a working set's retained children), which is the caller's defect, not the
// record's. It is thrown on, never left out. The guard's own key removal
// never makes such a write (ignoreShadowingKeys copies what refuses it).
function isWriteToSharedState (err) {
  return err instanceof TypeError && !(err instanceof StoredRecordError)
    && /object is not extensible|read[- ]only property|Cannot delete property/.test(String(err.message));
}

/**
 * The record's _id as text for a log line, without invoking anything on it.
 */
function recordId (record) {
  const id = record && typeof record === 'object' ? record._id : undefined;
  if (typeof id === 'string') return id.slice(0, 64);
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  if (id && id._bsontype === 'ObjectId' && typeof id.toHexString === 'function') {
    try { return id.toHexString(); } catch { /* fall through */ }
  }
  return id === undefined ? '(no _id)' : '(unreadable _id)';
}

// The error's kind and the code location that threw: enough to find the
// sink, with nothing from the record.
function reasonForLog (err) {
  if (err instanceof StoredRecordError) return err.message;
  const name = err && typeof err.name === 'string' ? err.name : 'Error';
  const stack = err && typeof err.stack === 'string' ? err.stack.split('\n') : [];
  const frame = stack.find(line => /^\s+at /.test(line));
  const where = frame ? frame.trim().replace(/^at\s+/, '').replace(/^.*\((.*)\)$/, '$1') : 'unknown location';
  return name + ' at ' + where.replace(/^.*?(lib\/)/, '$1');
}

/**
 * The guard of one server context. Kept on the context, so every loader of
 * that context shares one log-once set and one notice.
 * @param {Object} [ctx] the server context; its adminnotifies, when present,
 *   receives the notice
 */
function forContext (ctx) {
  if (ctx && ctx.storedRecordGuard) return ctx.storedRecordGuard;

  const logged = new Set();
  let skippedThisLoad = 0;

  function report (collection, record, err) {
    skippedThisLoad += 1;
    const id = recordId(record);
    const key = collection + '\u0000' + id;
    if (!logged.has(key) && logged.size < LOGGED_LIMIT) {
      logged.add(key);
      console.warn('Stored record left out of the data load: collection=' + collection + ' _id=' + id
        + ' reason=' + reasonForLog(err));
    }
  }

  // A field ignored or normalised; the record stays. Logged once per
  // (collection, _id, field), within the same limit; no notice.
  function ignoredField (collection, record, field) {
    const id = recordId(record);
    const key = collection + '\u0000' + id + '\u0000' + field;
    if (!logged.has(key) && logged.size < LOGGED_LIMIT) {
      logged.add(key);
      console.warn('Stored record field ignored: collection=' + collection + ' _id=' + id + ' field=' + field);
    }
  }

  // One notice per load in which a record was left out. adminnotifies keys
  // a notice by its message, so it stays one notice whose count grows (one
  // for each wording: with and without a left-out insulin or carbs amount).
  // @param {number} [clinicalLeftOut] treatments carrying insulin or carbs
  //   that this load left out
  function endLoad (clinicalLeftOut) {
    const skipped = skippedThisLoad;
    skippedThisLoad = 0;
    if (!skipped) return 0;
    const notifies = ctx && ctx.adminnotifies;
    if (notifies && typeof notifies.addNotify === 'function') {
      try {
        notifies.addNotify({ title: NOTICE.title, message: NOTICE.message + (clinicalLeftOut > 0 ? NOTICE.clinical : '') });
      } catch (err) {
        console.error('Could not raise the stored-record notice:', reasonForLog(err));
      }
    }
    return skipped;
  }

  /**
   * Run fn on each record; keep the records it did not throw on.
   * @param {string} collection
   * @param {Array} records
   * @param {Function} fn (record) => undefined, or the record's own copy to
   *   keep in its place (ignoreShadowingKeys on a record that refused a change)
   * @returns {Array} the records kept
   */
  function isolate (collection, records, fn) {
    if (!Array.isArray(records)) return records;
    const kept = [];
    for (const record of records) {
      try {
        const replacement = fn(record);
        kept.push(replacement === undefined ? record : replacement);
      } catch (err) {
        if (isWriteToSharedState(err)) throw err;
        report(collection, record, err);
      }
    }
    return kept;
  }

  const guard = { report, ignoredField, isolate, endLoad };
  if (ctx && typeof ctx === 'object' && Object.isExtensible(ctx)) {
    Object.defineProperty(ctx, 'storedRecordGuard', { value: guard, enumerable: false, configurable: true });
  }
  return guard;
}

module.exports = {
  forContext
  , assertReadable
  , ignoreShadowingKeys
  , carriesAmount
  , unreadableClinicalField
  , shadowedKey
  , toNumber
  , recordId
  , reasonForLog
  , StoredRecordError
  , isWriteToSharedState
  , NOTICE
  , SHADOWABLE
};
