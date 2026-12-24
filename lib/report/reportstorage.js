const storage = require('../client/storage').localStorage;
const COOKIE_KEY = 'reportProperties';
const defaultValues = {
    insulin: true,
    carbs: true,
    basal: true,
    notes: false,
    food: true,
    raw: false,
    iob: false,
    cob: false,
    predicted: false,
    openAps: false,
    insulindistribution: true,
    predictedTruncate: true,
    bgcheck: true,
    othertreatments: false,
    width: 1550,
    height: 600
};
let cachedProps;

const saveProps = function (props) {
    // Merge into the already-stored report properties instead of replacing
    // them: each report store saves only the subset of options it manages
    // (e.g. weektoweek saves just {scale}), so a replacement would wipe the
    // settings the other reports keep under the same shared key.
    let propsToSave = storage.get(COOKIE_KEY);
    if (propsToSave == null || typeof propsToSave !== 'object' || Array.isArray(propsToSave))
        propsToSave = {};
    for (const prop in props) {
        if (!Object.prototype.hasOwnProperty.call(defaultValues, prop))
            continue;
        propsToSave[prop] = props[prop];
    }
    storage.set(COOKIE_KEY, propsToSave);
};

const getValue = function (p) {
    if (!cachedProps)
        cachedProps = storage.get(COOKIE_KEY) || defaultValues;
    return cachedProps[p];
};

module.exports = {saveProps: saveProps, getValue: getValue};
