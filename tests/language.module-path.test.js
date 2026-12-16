'use strict';

// Translations are read relative to the language module, not to the working
// directory the process was started in.

var fs = require('fs');
var os = require('os');
var path = require('path');
require('should');

describe('language: loadLocalization resolves translations from the module', function () {
  var start = process.cwd();
  afterEach(function () { process.chdir(start); });

  [['without a path module', null], ['with a path module', path]].forEach(function (c) {
    it('loads the translations from another working directory, ' + c[0], function () {
      var language = require('../lib/language')(fs);
      language.set('de');
      process.chdir(os.tmpdir());
      if (c[1]) language.loadLocalization(fs, c[1]); else language.loadLocalization(fs);
      language.translate('Carbs').should.not.equal('Carbs');
    });
  });
});
