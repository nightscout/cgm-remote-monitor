'use strict';

var typedNumber = require('../client-core/typed-number');

// Tells the user about the first decimal field in `form` that does not hold
// clearly one number. When this returns true the form must not be sent.
module.exports = function refuseUnclearNumber ($, form, translate) {
  var field = $(form).find('input[inputmode=decimal]').filter(function () {
    return isNaN(typedNumber($(this).val()));
  }).first();
  if (!field.length) return false;

  var label = $(field[0].labels[0]);
  if (!label.length) label = field.closest('fieldset, td').find('legend, .translate').first();
  window.alert(label.text().trim().replace(/:$/, '') + ': ' + translate('%1 is not a valid number', { params: [field.val()] }));
  field.focus();
  return true;
};
