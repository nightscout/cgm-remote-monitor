'use strict';

var decimalInput = require('../client-core/careportal/decimal-input');

// Tells the user about the first decimal field in `form` that does not hold
// clearly one number. When this returns true the form must not be sent.
module.exports = function refuseUnclearNumber ($, form, translate) {
  var field = $(form).find('input[inputmode=decimal]').filter(function () {
    return decimalInput($(this).val()) === null;
  }).first();
  if (!field.length) return false;

  var name = field.closest('label, fieldset, td').find('.translate').first().text();
  window.alert(name + ': ' + translate('%1 is not a valid number', { params: [field.val()] }));
  field.focus();
  return true;
};
