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

  // The format names have already been validated and mapped to MIME types.
  // Use the last literal dot and an exact allowlist lookup: no generated
  // regular expression, and the existing case-sensitive lookup is preserved.
  return function (req, res, next) {
    var dot = req.path.lastIndexOf('.')
    if (dot === -1)
      return next()
    var type = getType[req.path.slice(dot + 1)]
    if (!type)
      return next()

    applyFormatExtension(req, type, req.path.length - dot)
    next()
  }
}
