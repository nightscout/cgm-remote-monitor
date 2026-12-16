const path = require('path');
const webpack = require('webpack');
const pluginArray = [];
// In dev mode, webpack-dev-middleware injects the HMR client into both
// entries (app + clock). With devtool='source-map' the shared modules
// emit .map files keyed by [name] and collide ("Multiple assets emit
// different content to the same filename js/bundle.app.js.map").
// eval-cheap-module-source-map embeds maps in eval()s so nothing is
// written to js/bundle.[name].js.map. Production keeps real .map files.
const sourceMapType = process.env.NODE_ENV === 'development'
  ? 'eval-cheap-module-source-map'
  : 'source-map';
const MomentTimezoneDataPlugin = require('moment-timezone-data-webpack-plugin');
const projectRoot = path.resolve(__dirname, '..');

/*
if (process.env.NODE_ENV === 'development') {
  console.log('Development environment detected, enabling Bundle Analyzer');
  const BundleAnalyzerPlugin = require('webpack-bundle-analyzer').BundleAnalyzerPlugin;

  pluginArray.push(new BundleAnalyzerPlugin({
    // Can be `server`, `static` or `disabled`.
    // In `server` mode analyzer will start HTTP server to show bundle report.
    // In `static` mode single HTML file with bundle report will be generated.
    // In `disabled` mode you can use this plugin to just generate Webpack Stats JSON file by setting
    // `generateStatsFile` to `true`.
    analyzerMode: 'static',
    // Host that will be used in `server` mode to start HTTP server.
    analyzerHost: '127.0.0.1',
    // Port that will be used in `server` mode to start HTTP server.
    analyzerPort: 8888,
    // Path to bundle report file that will be generated in `static` mode.
    // Relative to bundles output directory.
    reportFilename: 'bundle_report.html',
    // Module sizes to show in report by default.
    // Should be one of `stat`, `parsed` or `gzip`.
    // See "Definitions" section for more information.
    defaultSizes: 'parsed',
    // Automatically open report in default browser
    openAnalyzer: true,
    // If `true`, Webpack Stats JSON file will be generated in bundles output directory
    generateStatsFile: false,
    // Name of Webpack Stats JSON file that will be generated if `generateStatsFile` is `true`.
    // Relative to bundles output directory.
    statsFilename: 'stats.json',
    // Options for `stats.toJson()` method.
    // For example you can exclude sources of your modules from stats file with `source: false` option.
    // See more options here: https://github.com/webpack/webpack/blob/webpack-1/lib/Stats.js#L21
    statsOptions: null,
    // Log level. Can be 'info', 'warn', 'error' or 'silent'.
    logLevel: 'info'
  }));
}
*/

pluginArray.push(new webpack.ProvidePlugin({
  $: 'jquery',
  jQuery: 'jquery',
  'window.jQuery': 'jquery',
  'window.$': 'jquery'
}));

pluginArray.push(new webpack.ProvidePlugin({
  process: 'process/browser',
}));

// limit Timezone data from Moment

pluginArray.push(new MomentTimezoneDataPlugin({
  startYear: 2015,
  endYear: 2035,
}));

if (process.env.NODE_ENV === 'development') {
  const DevelopmentLintPlugin = require('./lint-plugin');
  pluginArray.push(new DevelopmentLintPlugin());
}

const rules = [
  {
    test: /\.(js|jsx)$/,
    use: {
      loader: 'babel-loader',
      options: {
        babelrc: true,
        cacheDirectory: true,
        extends: path.join(projectRoot, '/.babelrc')
      }
    }
  },
  {
    // Svelte 5 views for reports (REPORTS-concept_DE.md, Abschnitt 9/5).
    // Compiled components run through babel-loader afterwards for the
    // same browser targets as the rest of the bundle.
    test: /\.svelte$/,
    use: [
      {
        loader: 'babel-loader',
        options: {
          babelrc: true,
          cacheDirectory: true,
          extends: path.join(projectRoot, '/.babelrc')
        }
      },
      {
        loader: 'svelte-loader',
        options: {
          compilerOptions: { dev: process.env.NODE_ENV === 'development' }
        }
      }
    ]
  },
  {
    test: /\.css$/i,
    // Keep ordinary selectors global and inject CSS with webpack's own runtime.
    type: 'css/global',
    parser: { exportType: 'style' },
    // The selected UI structure styles use the same inline runtime as app CSS.
    exclude: /node_modules[\\/](?!jquery-ui[\\/]themes[\\/]base[\\/])/
  },
  {
    test: /\.(jpe?g|png|gif)$/i,
    type: 'asset/resource',
    generator: { filename: 'images/[contenthash][ext]' },
    exclude: /node_modules/
  }
];

const appEntry = ['./bundle/bundle.source.js'];
const clockEntry = ['./bundle/bundle.clocks.source.js'];
const pageEntries = Object.fromEntries(['reports', 'admin', 'profile', 'food'].map(name =>
  [name, ['./bundle/bundle.' + name + '.source.js']]));

let mode = 'production';
let publicPath = '/bundle/';

if (process.env.NODE_ENV === 'development') {
  mode = 'development';
  publicPath = '/devbundle/';
  pluginArray.push(new webpack.HotModuleReplacementPlugin());
  pluginArray.push(new webpack.NoEmitOnErrorsPlugin());

  // Resolve the exported subpath before appending its resource query.
  // Preserve HMR-only updates and avoid a new progress/runtime-error overlay.
  const hot = require.resolve('webpack-dev-middleware/client') + '?reload=false&progress=false&overlay=' +
    encodeURIComponent(JSON.stringify({runtimeErrors: false}));

  appEntry.unshift(hot);
  clockEntry.unshift(hot);
  Object.values(pageEntries).forEach(entry => entry.unshift(hot));
}

const optimization = {};


module.exports = {
  mode,
  experiments: { css: true },
  context: projectRoot,
  entry: {
    app: appEntry,
    clock: clockEntry,
    ...Object.fromEntries(Object.entries(pageEntries).map(([name, entry]) =>
      [name, {import: entry, dependOn: 'app'}]))
  },
  output: {
    path: path.resolve(projectRoot, './node_modules/.cache/_ns_cache/public'),
    publicPath,
    filename: 'js/bundle.[name].js',
    // Preserve the 32-character image names previously emitted by file-loader.
    hashDigestLength: 32,
    sourceMapFilename: 'js/bundle.[name].js.map',
    clean: true,
  },
  devtool: sourceMapType,
  optimization,
  plugins: pluginArray,
  module: {
    rules
  },
  resolve: {
    extensions: ['...', '.svelte'],
    mainFields: ['browser', 'module', 'main'],
    conditionNames: ['svelte', 'browser', 'import', 'default'],
    fallback: {
      'process/browser': require.resolve('process/browser'),
      events: require.resolve('events/'),
      crypto: false,
      vm: false
    }
  }
};
