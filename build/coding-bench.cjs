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
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const mode = args.includes('--agent') ? 'agent' : 'oracle';
const isJson = args.includes('--json');
const tasksFlag = readFlag('tasks');
const taskIds = tasksFlag ? tasksFlag.split(',').map((s) => s.trim()).filter(Boolean) : undefined;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'petpilot-coding-bench-'));
const bundleFile = path.join(tmpDir, 'coding-bench.cjs');

try {
  esbuild.buildSync({
    entryPoints: [path.join(root, 'src/main/agent/codingBenchmarkSuite.ts')],
    outfile: bundleFile,
    bundle: true,
    platform: 'node',
    external: ['electron'],
    logLevel: 'silent'
  });

  const { runCodingBenchmarkSuite } = require(bundleFile);
  runCodingBenchmarkSuite({
    mode,
    taskIds,
    provider: readFlag('provider'),
    baseUrl: readFlag('base-url') || process.env.OPENAI_BASE_URL,
    apiKey: readFlag('api-key') || process.env.OPENAI_API_KEY,
    model: readFlag('model') || process.env.OPENAI_MODEL
  })
    .then((report) => {
      process.stdout.write(isJson ? `${JSON.stringify(report, null, 2)}\n` : `${report.markdown}\n`);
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
