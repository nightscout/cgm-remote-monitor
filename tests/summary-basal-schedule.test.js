'use strict';

// The summary's profile basal schedule (lib/api2/summary/basaldataprocessor.js)
// across daylight saving changes, in server time zones that have them. Each
// time zone runs in its own child process, with a time and memory limit, so
// a computation that never ends fails its case instead of the test run.
// Synthetic values only.

require('should');
const path = require('path');
const childProcess = require('child_process');

const MODULE = path.join(__dirname, '..', 'lib/api2/summary/basaldataprocessor.js');

// Runs in the child. Finds the year's offset changes in the child's TZ and
// reports, for each, what the processor computed around it.
function probe (modulePath) {
  const bp = require(modulePath);
  const H = 3600e3;
  const pad = n => String(n).padStart(2, '0');
  const hhmm = t => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const localDate = t => { const d = new Date(t); return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); };

  const transitions = [];
  for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2027, 0, 1); t += H) {
    if (new Date(t).getTimezoneOffset() !== new Date(t + H).getTimezoneOffset()) {
      transitions.push({ at: t + H, fallBack: new Date(t + H).getTimezoneOffset() > new Date(t).getTimezoneOffset() });
    }
  }

  const single = [{ time: '00:00', value: 0.8 }];
  const multi = [{ time: '00:00', value: 0.8 }, { time: '01:30', value: 0.6 }, { time: '02:30', value: 0.7 }
    , { time: '06:00', value: 1.0 }, { time: '22:00', value: 0.9 }];

  const realNow = Date.now;
  const results = transitions.map(function (transition) {
    const out = { fallBack: transition.fallBack, windows: [], summaries: [] };

    // The schedule across the change, from a day and a half before to a
    // day and a half after.
    for (const basals of [single, multi]) {
      const start = transition.at - 36 * H;
      const end = transition.at + 36 * H;
      const segments = bp._profileBasalsInWindow(basals, start, end);
      const midnights = new Set();
      for (let t = start + 60e3; t < end; t += 60e3) if (hhmm(t) === '00:00') midnights.add(localDate(t));
      out.windows.push({
        count: segments.length
        , increasing: segments.every((s, i) => i === 0 || s.start > segments[i - 1].start)
        // Each segment after the first starts at its schedule time, or
        // (spring forward only) where the clock skipped that time.
        , onSchedule: segments.slice(1).every(s => basals.some(b => b.time === hhmm(s.start))
          || (!transition.fallBack && Math.abs(s.start - transition.at) <= H))
        , midnightSegments: segments.slice(1).filter(s => hhmm(s.start) === '00:00').length
        , midnights: midnights.size
        , single: basals === single
      });
    }

    // A summary two and a quarter days after the change, with an ordinary
    // temp basal still inside the treatment window, and with durations that
    // are not a positive number of minutes.
    const now = transition.at + 54 * H;
    Date.now = () => now;
    try {
      const unusable = [-1, -1440, -1e5, -1e9, NaN, Infinity, -Infinity, 'x', '', null, {}, []];
      const cases = [{ duration: 30 }].concat(unusable.map(d => ({ duration: d })));
      for (const basals of [single, multi]) {
        for (const c of cases) {
          const temp = { created_at: new Date(now - 56 * H).toISOString(), duration: c.duration, absolute: 0.5 };
          const begun = realNow();
          const temps = bp.processTempBasals({ basal: basals }, [temp], now - 6 * H);
          out.summaries.push({ ok: Array.isArray(temps), ms: realNow() - begun
            , finite: temps.every(t => Number.isFinite(t.start) && t.duration >= 0) });
        }
      }
      // A temp basal dated far in the future.
      const begun = realNow();
      bp.processTempBasals({ basal: single }, [{ created_at: '9999-01-01T00:00:00Z', duration: 30, absolute: 1 }], now - 6 * H);
      out.future = realNow() - begun;
      // A schedule time that cannot be read ends that gap, not the summary.
      out.unreadable = Array.isArray(bp.processTempBasals({ basal: [{ time: '00:00', value: 1 }, { time: 7, value: 2 }] }
        , [{ created_at: new Date(now - 30 * H).toISOString(), duration: 30, absolute: 1 }], now - 6 * H));
    } finally {
      Date.now = realNow;
    }
    return out;
  });
  const day = Date.UTC(2026, 5, 1, 0, 30);
  const fixed = bp._profileBasalsInWindow([{ time: '00:00', value: 1 }, { time: '12:00', value: 2 }], day, day + 48 * H)
    .map(s => new Date(s.start).toISOString());
  process.stdout.write(JSON.stringify({ transitions: results, fixed: fixed }));
}

function runIn (tz) {
  const script = '(' + probe.toString() + ')(' + JSON.stringify(MODULE) + ')';
  const res = childProcess.spawnSync(process.execPath, ['--max-old-space-size=256', '-e', script], {
    env: Object.assign({}, process.env, { TZ: tz }), timeout: 30000, encoding: 'utf8'
  });
  if (res.status !== 0 || res.signal) {
    throw new Error(tz + ': the probe did not finish (status ' + res.status + ', signal ' + res.signal + '): '
      + String(res.stderr).slice(-600));
  }
  return JSON.parse(res.stdout);
}

describe('summary profile basal schedule across daylight saving changes', function () {
  this.timeout(120000);

  for (const tz of ['America/Los_Angeles', 'Europe/Berlin', 'Australia/Sydney']) {
    it(tz + ': fall-back and spring-forward days end, stay on schedule and give one segment per local midnight', function () {
      const results = runIn(tz).transitions;
      results.map(r => r.fallBack).sort().should.eql([false, true]);
      for (const r of results) {
        for (const w of r.windows) {
          w.increasing.should.equal(true);
          w.onSchedule.should.equal(true);
          w.midnightSegments.should.equal(w.midnights);
          if (w.single) w.count.should.equal(w.midnights + 1);
        }
        r.summaries.length.should.equal(26);
        for (const s of r.summaries) {
          s.ok.should.equal(true);
          s.finite.should.equal(true);
          s.ms.should.be.below(2000);
        }
        r.future.should.be.below(2000);
        r.unreadable.should.equal(true);
      }
    });
  }

  it('in UTC the schedule is unchanged: one segment at each schedule time of each day', function () {
    const result = runIn('UTC');
    result.transitions.should.have.length(0);
    result.fixed.should.eql(['2026-06-01T00:30:00.000Z', '2026-06-01T12:00:00.000Z'
      , '2026-06-02T00:00:00.000Z', '2026-06-02T12:00:00.000Z', '2026-06-03T00:00:00.000Z']);
  });
});
