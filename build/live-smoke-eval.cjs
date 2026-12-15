#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const args = process.argv.slice(2);

function readFlag(name) {
  const prefix = `--${name}=`;
  const found = args.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const isLive = args.includes('--live');
const isJson = args.includes('--json');
const liveEndpoint = readFlag('endpoint');
const liveModel = readFlag('model');
const liveApiKey = readFlag('api-key');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-smoke-gate-'));
const bundleFile = path.join(tmpDir, 'smoke-gate.cjs');

try {
  esbuild.buildSync({
    entryPoints: [path.join(root, 'src/main/agent/liveSmokeGate.ts')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    external: ['electron'],
    logLevel: 'silent'
  });

  const { runPreReleaseSmokeGate, formatSmokeGateReport } = require(bundleFile);
  runPreReleaseSmokeGate({
    cwd: root,
    live: isLive,
    liveEndpoint,
    liveModel,
    liveApiKey
  })
    .then((report) => {
      if (isJson) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      } else {
        process.stdout.write(`${formatSmokeGateReport(report)}\n`);
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
      process.exit(report.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(err);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      process.exit(1);
    });
} catch (err) {
  console.error(err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
}
