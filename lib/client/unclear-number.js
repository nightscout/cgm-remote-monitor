'use strict';

var typedNumber = require('../client-core/typed-number');

// Tells the user about the first decimal field in `form` that does not hold
// clearly one number. When this returns true the form must not be sent.
// `read` reads a form's other fields too, marked inputmode=text (Careportal).
module.exports = function refuseUnclearNumber ($, form, translate, read) {
  var field = $(form).find(read ? 'input[inputmode]' : 'input[inputmode=decimal]').filter(function () {
    return isNaN((read || typedNumber)($(this).val(), this.id));
  }).first();
  if (!field.length) return false;

  var label = $(field[0].labels[0]);
  if (!label.length) label = field.closest('fieldset, td').find('legend, .translate').first();
  window.alert(label.text().trim().replace(/:$/, '') + ': ' + translate('%1 is not a valid number', { params: [field.val()] }));
  field.focus();
  return true;
};
