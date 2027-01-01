#!/usr/bin/env python3
"""Render a committed test shape: tests/fixtures/shapes/<name>.shape.json.

    python3 tools/render-test-shape.py NAME [--days N] [--kind cgm|loop] [--compact-status]
        [--gap START_H END_H]... [--last-reading H] [--domains entries,devicestatus,treatments]
        > tests/fixtures/shapes/NAME.shape.json

A shape is one synthetic single site: entries, treatments, devicestatus and profile documents whose
times are real values at a fixed render anchor (2023-11-14, years before any run). The test loader
(tests/support/shape.js) shifts every clinical time by whole 5-minute cycles so the newest cycle lands
at the moment of load. Synthetic data only: every value comes from a seeded generator (Python's
random.Random with string seeds), nothing is copied from a real trace, and the same arguments always
give the same bytes. Standard library only.

  --days N          days of history ending at the anchor (3 to 60); 0 renders a site with no data
  --kind cgm        a CGM uploader with a profile: one reading and one battery-only status per
                    5 minutes, a meal bolus and a correction bolus per day (default)
  --kind loop       a Loop site: Loop's devicestatus (a second status 1 s later in 7 of every 20
                    cycles), 226 temp basals, 3 boluses, 3 carb entries and 1 override per day, a
                    site change every second day, two profile revisions
  --compact-status  keep each Loop status to the fields the server reads (device, created_at, loop
                    iob/cob/enacted, pump battery/reservoir, uploader battery); drops the predicted
                    curve and the radio and override detail that make a full status about 1.5 KB
  --gap A B         a hole [A h, B h) relative to the anchor, both negative; repeatable
  --last-reading H  nothing after the anchor + H hours (H <= 0)
  --domains LIST    which of entries, devicestatus, treatments --gap and --last-reading drop
                    (default all three, the uploader off; `entries` alone is a sensor dropout)

Each file records its command in `render`. The documents follow the single-site cases of the
multitenant bench generator (synthetic-history-looping-2d-v2, seed 20261121, tenant ordinal 0 of
one), so a shape rendered here and a bench fixture with the same spec hold the same documents.
"""
import argparse
import collections
import hashlib
import json
import math
import random
import sys
from datetime import datetime, timezone

MODE = 'synthetic-history-looping-2d-v2'
DEVICE = 's4_history_fixture_looping_2d_v2'
SEED = 20261121
STEP_MS = 300_000
CYCLES_PER_DAY = 288
DAY_MS = 86_400_000
H = 3_600_000
ANCHOR = 1_700_000_000_000 // STEP_MS * STEP_MS
DOMAINS = ('entries', 'devicestatus', 'treatments')
MEAL_MINUTES = (450, 750, 1110)        # 07:30, 12:30, 18:30 UTC, jittered per day by up to 30 min
LOOP_DAY = dict(tempBasal=226, bolus=3, carbs=3, override=1)
LOOP_SITE_CHANGE_EVERY_DAYS = 2
LOOP_EXTRA = (7, 20)
LOOP_EXTRA_DELAY_MS = 1_000
PROFILES = dict(loop=2, cgm=1)
DS_PREFIX = {'loop': 'loop://', 'cgm': 'xdrip://'}
DIRECTIONS = ((-17.5, 'DoubleDown'), (-10, 'SingleDown'), (-5, 'FortyFiveDown'), (5, 'Flat'),
              (10, 'FortyFiveUp'), (17.5, 'SingleUp'))


# `+ 0.0` turns a rounded -0.0 into 0.0.
def _r1(x):
    return round(x, 1) + 0.0


def _r2(x):
    return round(x, 2) + 0.0


def _iso(stamp):
    return datetime.fromtimestamp(stamp / 1000, tz=timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _uuid(*parts):
    x = hashlib.sha256(':'.join(map(str, parts)).encode()).hexdigest()
    return f'{x[:8]}-{x[8:12]}-4{x[13:16]}-8{x[17:20]}-{x[20:32]}'


def _schedule(values, step_hours):
    return [{'time': f'{hour:02d}:00', 'value': value, 'timeAsSeconds': hour * 3600}
            for hour, value in zip(range(0, 24, step_hours), values)]


def _direction(delta15):
    per5 = delta15 / 3
    for limit, name in DIRECTIONS:
        if per5 < limit:
            return name
    return 'DoubleUp'


def make_spec(days, kind, gaps, last_reading, domains):
    spec = dict(mode=MODE, anchorUnixMs=ANCHOR, seed=SEED, cgmOnlyPercent=100 if kind == 'cgm' else 0,
                cgmOnlyWithoutProfilePercent=0, deepHistoryTenants=0, deepHistoryDays=90, historyDays=days)
    if kind != 'cgm':
        spec['kind'] = kind
    if gaps:
        spec['gaps'] = [[int(s * H), int(e * H)] for s, e in gaps]
    if last_reading is not None:
        spec['lastReading'] = int(last_reading * H)
    if domains:
        spec['gapDomains'] = domains
    if not 3 <= days <= 60:
        raise SystemExit('--days must be 0 or 3 to 60')
    if not all(s < e <= 0 for s, e in spec.get('gaps', [])):
        raise SystemExit('--gap needs START < END <= 0 (hours before the anchor)')
    if spec.get('lastReading', 0) > 0:
        raise SystemExit('--last-reading must be <= 0')
    if not set(spec.get('gapDomains', [])) <= set(DOMAINS):
        raise SystemExit('--domains takes entries, devicestatus, treatments')
    return spec


def silent(spec, stamp, domain):
    """Whether a `domain` document with clinical time `stamp` (ms) is dropped by the gaps or lastReading."""
    if domain not in spec.get('gapDomains', DOMAINS):
        return False
    rel = stamp - spec['anchorUnixMs']
    return ('lastReading' in spec and rel > spec['lastReading']) or any(a <= rel < b for a, b in spec.get('gaps', ()))


class Site:
    """Everything one site's documents are built from; deterministic from the spec."""

    def __init__(self, spec):
        self.spec, self.ordinal = spec, 0
        self.kind = 'cgm' if spec['cgmOnlyPercent'] == 100 else spec['kind']
        self.days = spec['historyDays']
        self.n = self.days * CYCLES_PER_DAY
        self.anchor = spec['anchorUnixMs']
        self.first = self.anchor - (self.n - 1) * STEP_MS
        self.treatments = self._treatments()
        self._series(self.n)

    def stamp(self, index):
        return self.first + index * STEP_MS

    def _rng(self, *parts):
        return random.Random(':'.join(map(str, ('looping-v2', self.spec['seed'], self.ordinal) + parts)))

    def _treatments(self):
        """(cycle, eventType, insulin, carbs, extra) per 288-cycle block counted forward from the first cycle."""
        out = []
        for block in range(self.days):
            base = block * CYCLES_PER_DAY
            block_start = self.stamp(base)
            rng = self._rng('block', block_start)
            minute = lambda c: ((block_start + c * STEP_MS) % DAY_MS) // 60_000
            by_minute = {minute(c): c for c in range(CYCLES_PER_DAY)}

            def at(clock_minute):
                return base + by_minute[(clock_minute // 5 * 5) % 1440]

            meals = [at(m + 5 * rng.randrange(-6, 7)) for m in MEAL_MINUTES]
            carbs = [rng.choice((30, 40, 45, 50, 60, 75)) for _ in meals]
            if self.kind == 'cgm':
                out.append((meals[1], 'Meal Bolus', _r2(carbs[1] / 10), carbs[1], None))
                out.append((at(1260 + 5 * rng.randrange(0, 12)), 'Correction Bolus', _r2(rng.randrange(2, 7) * 0.5), None, None))
                continue
            for c, g in zip(meals, carbs):
                out.append((c, 'Carb Correction', None, g, None))
                out.append((c, 'Correction Bolus', _r2(round(g / 10 * 0.7 / 0.05) * 0.05), None, 'manual'))
            for c in sorted(rng.sample(range(CYCLES_PER_DAY), LOOP_DAY['tempBasal'])):
                out.append((base + c, 'Temp Basal', None, None, _r2(rng.randrange(0, 33) * 0.05)))
            first, second = sorted(rng.sample(range(CYCLES_PER_DAY), 2))
            out.append((base + first, 'Temporary Override', None, None, rng.choice(('Exercise', 'Pre-Meal'))))
            if block % LOOP_SITE_CHANGE_EVERY_DAYS == LOOP_SITE_CHANGE_EVERY_DAYS - 1:
                out.append((base + second, 'Site Change', None, None, None))
        out.sort(key=lambda t: (t[0], t[1]))
        return out

    def _series(self, cycles):
        """Per-cycle SGV, IOB, COB, battery and reservoir."""
        phase = (self.ordinal * 0.37) % (2 * math.pi)
        bolus = collections.defaultdict(float)
        carbs = collections.defaultdict(float)
        tbr = {}
        for c, kind_, insulin, carb, extra in self.treatments:
            if insulin:
                bolus[c] += insulin
            if carb:
                carbs[c] += carb
            if kind_ == 'Temp Basal':
                tbr[c] = extra
        self.tbr = tbr
        sgv, iob, cob, battery, reservoir = [], [], [], [], []
        noise, insulin_on_board, carbs_on_board, rate = 0.0, 0.0, 0.0, 0.8
        rng = self._rng('series')
        meal_effect = collections.defaultdict(float)
        res = 180.0
        for i in range(cycles):
            stamp = self.stamp(i)
            if i in carbs:
                for k in range(48):           # 4 h absorption, peak at 1 h
                    x = k / 12
                    meal_effect[i + k] += carbs[i] * 1.6 * x * math.exp(1 - x)
                carbs_on_board += carbs[i]
            if i in tbr:
                rate = tbr[i]
            delivered = bolus.get(i, 0.0) + rate / 12
            insulin_on_board = insulin_on_board * 0.983 + bolus.get(i, 0.0) + (rate - 0.8) / 12
            carbs_on_board = max(0.0, carbs_on_board - 30 / 12)
            res = res - delivered if res - delivered > 20 else 180.0
            noise = 0.85 * noise + rng.gauss(0, 3.0)
            day = 2 * math.pi * (stamp % DAY_MS) / DAY_MS
            value = 135 + 30 * math.sin(day + phase) + meal_effect.pop(i, 0.0) - 9 * insulin_on_board + noise
            sgv.append(int(max(40, min(400, round(value)))))
            iob.append(_r2(max(-2.0, insulin_on_board)))
            cob.append(int(round(carbs_on_board)))
            battery.append(100 - (i // 6 + self.ordinal) % 70)
            reservoir.append(_r1(res))
        self.sgv, self.iob, self.cob, self.battery, self.reservoir = sgv, iob, cob, battery, reservoir

    def ds_stamps(self):
        """(cycle index, offset ms, which) for every devicestatus document, in time order."""
        out = []
        for i in range(self.n):
            if self.kind == 'loop':
                out.append((i, 0, 'loop'))
                if (i * LOOP_EXTRA[0]) % LOOP_EXTRA[1] < LOOP_EXTRA[0]:
                    out.append((i, LOOP_EXTRA_DELAY_MS, 'recommendation'))
            else:
                out.append((i, 0, self.kind))
        return out

    @property
    def store_name(self):
        return 'Default'


# ------------------------------------------------------------------ documents

def entries(t):
    out = []
    for i in range(t.n):
        stamp = t.stamp(i)
        if silent(t.spec, stamp, 'entries'):
            continue
        delta = t.sgv[i] - t.sgv[i - 1] if i else 0
        out.append(dict(type='sgv', device=DEVICE, direction=_direction(t.sgv[i] - t.sgv[max(0, i - 3)]),
                        sgv=t.sgv[i], date=stamp, dateString=_iso(stamp), delta=delta, noise=1,
                        filtered=t.sgv[i] * 1000 + 176, unfiltered=t.sgv[i] * 1000 - 224, rssi=100, utcOffset=0))
    return out


def _prediction(t, i, length, slope_decay, offset=0.0):
    bg, slope = t.sgv[i], (t.sgv[i] - t.sgv[max(0, i - 3)]) / 3
    out, value = [], float(bg)
    for k in range(length):
        value += slope * (slope_decay ** k) - t.iob[i] * 0.6 * math.exp(-k / 24) + offset
        out.append(int(max(39, min(401, round(value)))))
    return out


def _loop_status(t, i, iso, which):
    """Loop: a stored recommendation; the first of a cycle carries the enacted dose (about 1.5 KB)."""
    rate = t.tbr.get(i, 0.8)
    doc = {'device': DS_PREFIX['loop'] + DEVICE, 'created_at': iso,
           'loop': {'name': 'Loop', 'version': '3.4.4', 'timestamp': iso,
                    'iob': {'iob': t.iob[i], 'timestamp': iso}, 'cob': {'cob': t.cob[i], 'timestamp': iso},
                    'predicted': {'startDate': iso, 'values': _prediction(t, i, 82, 0.93)},
                    'automaticDoseRecommendation': {'timestamp': iso, 'tempBasalAdjustment': {'rate': rate, 'duration': 30},
                                                    'bolusVolume': 0},
                    'recommendedBolus': 0},
           'pump': {'clock': iso, 'pumpID': 'synthetic-' + str(t.ordinal % 997), 'manufacturer': 'Insulet', 'model': 'Dash',
                    'battery': {'percent': 100 - i % 100}, 'suspended': False, 'bolusing': False,
                    'reservoir': t.reservoir[i], 'secondsFromGMT': 0},
           'uploader': {'name': 'iPhone', 'timestamp': iso, 'battery': t.battery[i], 'model': 'iPhone15,2',
                        'systemVersion': '17.5.1', 'batteryState': 'unplugged'},
           'override': {'active': False, 'timestamp': iso, 'currentCorrectionRange': {'minValue': 100, 'maxValue': 115}},
           'radioAdapter': {'hardware': 'RileyLink', 'name': 'synthetic', 'firmwareVersion': 'ble_rfspy 2.0',
                            'RSSI': -60 - i % 20, 'pumpRSSI': -70 - i % 15}}
    if which == 'loop':
        doc['loop']['enacted'] = {'rate': rate, 'duration': 30, 'timestamp': iso, 'received': True, 'bolusVolume': 0}
    return doc


def _compact(doc):
    """The fields of a Loop status the server reads: pill IOB/COB, the loop and pump plugins' state."""
    loop = {k: doc['loop'][k] for k in ('name', 'version', 'timestamp', 'iob', 'cob', 'enacted') if k in doc['loop']}
    pump = {k: doc['pump'][k] for k in ('clock', 'battery', 'reservoir', 'suspended')}
    return {'device': doc['device'], 'created_at': doc['created_at'], 'loop': loop, 'pump': pump,
            'uploader': {'battery': doc['uploader']['battery']}}


def _cgm_status(t, i, iso, which):
    return {'device': DS_PREFIX['cgm'] + DEVICE, 'created_at': iso, 'uploader': {'battery': t.battery[i]}}


def devicestatus(t, compact=False):
    build = _loop_status if t.kind == 'loop' else _cgm_status
    out = [build(t, i, _iso(t.stamp(i) + offset), which) for i, offset, which in t.ds_stamps()
           if not silent(t.spec, t.stamp(i) + offset, 'devicestatus')]
    return [_compact(d) for d in out] if compact else out


def _store(t, rng, scale):
    hours = 2 if t.kind == 'loop' else 1      # Loop's document also carries loopSettings
    basal = [_r2(rng.randrange(10, 25) * 0.05 * scale) for _ in range(24 // hours)]
    isf, cr = rng.randrange(35, 70), rng.randrange(7, 15)
    return {t.store_name: {
        'dia': 6 if t.kind == 'loop' else 5, 'carbratio': _schedule([cr, cr + 2, cr + 1, cr], 6),
        'sens': _schedule([isf, isf - 5, isf, isf + 5], 6), 'basal': _schedule(basal, hours),
        'target_low': _schedule([100, 95, 100], 8), 'target_high': _schedule([120, 115, 120], 8),
        'units': 'mg/dl', 'timezone': 'UTC', 'delay': 20, 'carbs_hr': 20, 'startDate': '1970-01-01T00:00:00.000Z'}}


def profiles(t):
    count = PROFILES[t.kind]
    out = []
    for r in range(count):
        stamp = t.first + (t.n - 1) * STEP_MS * r // count
        iso = _iso(stamp)
        rng = t._rng('profile', r)
        doc = {'defaultProfile': t.store_name, 'startDate': iso, 'created_at': iso, 'mills': stamp, 'units': 'mg/dl',
               'enteredBy': DEVICE, 'store': _store(t, rng, 1 + 0.05 * r)}
        if t.kind == 'loop':
            doc['loopSettings'] = {'dosingEnabled': True, 'dosingStrategy': 'tempBasalOnly', 'maximumBasalRatePerHour': 3.2,
                                   'maximumBolus': 8, 'minimumBGGuard': 75, 'preMealTargetRange': [80, 90],
                                   'deviceToken': hashlib.sha256(f'device:{t.ordinal}'.encode()).hexdigest(),
                                   'bundleIdentifier': 'org.example.synthetic.loop',
                                   'overridePresets': [{'name': 'Exercise', 'symbol': 'E', 'duration': 3600,
                                                        'targetRange': [140, 160], 'insulinNeedsScaleFactor': 0.6},
                                                       {'name': 'Pre-Meal', 'symbol': 'M', 'duration': 3600,
                                                        'targetRange': [80, 90], 'insulinNeedsScaleFactor': 1.0}]}
        out.append(doc)
    return out


def treatments(t):
    out = []
    for c, kind_, insulin, carbs, extra in t.treatments:
        stamp = t.stamp(c)
        if silent(t.spec, stamp, 'treatments'):
            continue
        iso = _iso(stamp)
        ident = (t.spec['seed'], t.ordinal, c, kind_)
        doc = {'eventType': kind_, 'created_at': iso, 'enteredBy': DEVICE, 'utcOffset': 0}
        if insulin is not None:
            doc['insulin'] = insulin
        if carbs is not None:
            doc['carbs'] = carbs
        if t.kind == 'loop':
            if kind_ == 'Temporary Override':
                doc['_id'] = _uuid(*ident).upper()
            elif kind_ != 'Site Change':
                doc['syncIdentifier'] = hashlib.sha256(':'.join(map(str, ident)).encode()).hexdigest()
            if kind_ == 'Temp Basal':
                doc.update(duration=30, rate=extra, absolute=extra, temp='absolute', automatic=True,
                           amount=_r2(extra / 2), insulinType='Novolog', timestamp=iso, reason='loop')
            elif kind_ == 'Correction Bolus':
                doc.update(automatic=False, type='normal', duration=0, programmed=insulin, unabsorbed=0,
                           insulinType='Novolog', timestamp=iso)
            elif kind_ == 'Carb Correction':
                doc['absorptionTime'] = 180
            elif kind_ == 'Temporary Override':
                preset = {'Exercise': ([140, 160], 0.6), 'Pre-Meal': ([80, 90], 1.0)}[extra]
                doc.update(reason=extra, duration=3600, correctionRange=preset[0], insulinNeedsScaleFactor=preset[1])
        out.append(doc)
    return out


def main(argv):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('name')
    p.add_argument('--days', type=int, default=0)
    p.add_argument('--kind', choices=('cgm', 'loop'), default='cgm')
    p.add_argument('--compact-status', action='store_true')
    p.add_argument('--gap', nargs=2, type=float, action='append', default=[])
    p.add_argument('--last-reading', type=float)
    p.add_argument('--domains')
    a = p.parse_args(argv)
    if a.compact_status and a.kind != 'loop':
        raise SystemExit('--compact-status applies to --kind loop')
    out = {'shape': 1, 'name': a.name, 'anchorMs': ANCHOR, 'render': 'tools/render-test-shape.py ' + ' '.join(argv),
           'generator': 'tools/render-test-shape.py (synthetic, seeded)', 'collections': {}}
    if a.days:
        spec = make_spec(a.days, a.kind, a.gap, a.last_reading, a.domains.split(',') if a.domains else None)
        t = Site(spec)
        out['spec'] = spec
        out['collections'] = {'entries': entries(t), 'treatments': treatments(t),
                              'devicestatus': devicestatus(t, a.compact_status), 'profile': profiles(t)}
    else:
        out['collections'] = {k: [] for k in ('entries', 'treatments', 'devicestatus', 'profile')}
    out['counts'] = {k: len(v) for k, v in out['collections'].items()}
    json.dump(out, sys.stdout, separators=(',', ':'), sort_keys=True)
    print()


if __name__ == '__main__':
    main(sys.argv[1:])
