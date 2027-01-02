const { spawnSync } = require('node:child_process');
const path = require('node:path');
const runner = path.resolve(__dirname, '../build/intovo-runtime.cjs');
const result = spawnSync(
  process.execPath,
  [runner, path.join(__dirname, 'computer-use.cjs'), ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    env: { ...process.env, PETPILOT_OFFICE_CLI: process.env.PETPILOT_OFFICE_CLI || 'soffice' }
  }
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
