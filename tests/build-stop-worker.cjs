const path = require('node:path');
const { buildSync } = require('esbuild');

// The test bundles run from temporary directories, like the main process
// entry in out/main. Exercise the same worker beside each entry.
module.exports = function buildStopWorker(directory) {
  buildSync({
    entryPoints: [path.resolve(__dirname, '../src/main/drivers/commandStopWorker.ts')],
    outfile: path.join(directory, 'commandStopWorker.js'),
    platform: 'node',
    bundle: true
  });
};
