'use strict';

var typedNumber = require('../client-core/typed-number');

// Tells the user about the first decimal field in `form` that does not hold
// clearly one number. A custom reader can also handle inputs marked inputmode=text.
module.exports = function refuseUnclearNumber ($, form, translate, read) {
  var fields = $(form).find(read ? 'input[inputmode]' : 'input[inputmode=decimal]');
  var field = fields.filter(function () {
    var value = $(this).val();
    return Number.isNaN(read ? read(value, this.id) : typedNumber(value));
  }).first();
  if (!field.length) return false;

  var label = $(field[0].labels?.[0]);
  if (!label.length) label = field.closest('fieldset, td').find('legend, .translate').first();
  window.alert(label.text().trim().replace(/:$/, '') + ': ' + translate('%1 is not a valid number', { params: [field.val()] }));
  field.focus();
  return true;
};
