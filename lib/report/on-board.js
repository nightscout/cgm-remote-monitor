'use strict';

// Index by measurement time once per report. An upload can arrive after midnight
// and can contain IOB and COB from different days.
module.exports = function onBoard (key, data, plugin, profile) {
  const measurements = [];
  (data.devicestatus || []).forEach(status => {
    const sample = plugin.fromDeviceStatus(status);
    let value = sample?.[key];
    if (typeof value === 'string' && value.trim()) value = Number(value);
    if (Number.isFinite(value) && Number.isFinite(sample.mills)) measurements.push({mills: sample.mills, value});
  });
  measurements.sort((a, b) => a.mills - b.mills);

  return function forDay (start) {
    const end = +start.clone().add(1, 'day').startOf('day');
    const points = measurements.filter(point => point.mills >= +start && point.mills < end);
    if (points.length) return {points, estimated: false};

    // Preserve gaps when there is no input. Never mix calculated samples into
    // a day with device measurements or borrow another day's device status.
    const treatments = data.treatments || [];
    const since = +start.clone().subtract(1, 'day');
    if (profile?.hasData() && treatments.some(t => t.mills >= since && t.mills < end && (key === 'iob' ? t.insulin : t.carbs))) {
      for (const time = start.clone(); +time < end; time.add(5, 'minutes')) {
        const sample = key === 'iob' ? plugin.calcTotal(treatments, [], profile, time.toDate())
          : plugin.cobTotal(treatments, [], profile, time.toDate());
        if (Number.isFinite(sample[key])) points.push({mills: +time, value: sample[key]});
      }
    }
    return {points, estimated: points.length > 0};
  };
};
