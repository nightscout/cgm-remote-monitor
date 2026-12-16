var mime = require('mime-types')
var applyFormatExtension = require('./apply-format-extension')

module.exports = function (formats) {
  if (!Array.isArray(formats))
    throw new TypeError('Formats must be an array.')

  var getType = Object.create(null)

  formats.forEach(function (format) {
    if (!/^\w+$/.test(format))
      throw new TypeError('Invalid format - must be a word.')

    // The v1 status endpoint explicitly negotiates application/javascript.
    // Keep that API contract even though mime-types 3 maps js to text/javascript.
    var type = getType[format] = format === 'js' ? 'application/javascript' : mime.lookup(format)
    if (!type || type === 'application/octet-stream')
      throw new Error('Invalid format.')
  })

  var regexp = new RegExp('\\.(' + formats.join('|') + ')$', 'i')

  return function (req, res, next) {
    var match = req.path.match(regexp)
    if (!match)
      return next()
    var type = getType[match[1]]
    if (!type)
      return next()

    applyFormatExtension(req, type, match[0].length)
    next()
  }
}