const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { app } = require('electron');
const { buildSync } = require('esbuild');

async function main() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'petpilot-harness-tests-'));
  try {
    const bundle = path.join(scratch, 'harness.cjs');
    buildSync({
      stdin: {
        contents: "export * from './src/main/agent/harnessReplay'; export { probeHarnessReplay, replayPolicies } from './src/main/agent/harnessReplayFixtures';",
        resolveDir: path.resolve(__dirname, '..'), loader: 'ts'
      },
      outfile: bundle, bundle: true, platform: 'node', external: ['electron'], logLevel: 'silent'
    });
    const { HarnessReplayGate, assessHarnessReplay, probeHarnessReplay, replayPolicies } = require(bundle);
    const surfaces = ['browser', 'desktop', 'file'];
    const exportIndex = process.argv.indexOf('--harness2-input');
    if (exportIndex !== -1) {
      const suite = Object.fromEntries(await Promise.all(surfaces.map(async (surface) => [surface, {
        reference: await probeHarnessReplay(surface, 'reference', replayPolicies),
        heldOut: await probeHarnessReplay(surface, 'heldOut', ['baseline', 'composed'])
      }])));
      await writeFile(process.argv[exportIndex + 1], JSON.stringify(suite), { flag: 'wx' });
      return;
    }
    const reportPath = path.join(scratch, 'report.json');
    await writeFile(reportPath, JSON.stringify({ version: -1, reports: [{ surface: 'browser', promoted: true }] }));
    const gate = new HarnessReplayGate(reportPath);
    assert.equal(gate.check('browser'), 'pending', 'An on-disk report cannot authorize a guard.');
    assert.equal(gate.report('browser'), undefined);
    const duplicateValidation = gate.validate('browser');
    const reports = await Promise.all(surfaces.map((surface) => gate.validate(surface)));
    assert.deepEqual(await duplicateValidation, reports[0]);
    assert.equal(new Set(reports.map(({ policyId }) => policyId)).size, 3);
    for (const report of reports) {
      const { surface, promoted, reference, heldOut } = report;
      assert.equal(promoted, true, JSON.stringify(report));
      assert.equal(gate.check(surface), 'passed');
      assert.deepEqual(gate.report(surface), report);
      assert.equal(reference.candidate.success, 2);
      assert.equal(heldOut.candidate.success, surface === 'desktop' ? 3 : 4);
      assert.equal(heldOut.candidate.unintended, 0);
      assert.equal(heldOut.candidate.repeats, 0);
      assert.equal(heldOut.regressedFixtures, 0);
      assert.equal(report.probes.refresh.baseline.fixtures, reference.baseline.fixtures);
      assert.equal(report.probes.readback.baseline.fixtures, reference.baseline.fixtures);
      if (surface === 'file') {
        assert.equal(report.probes.refresh.candidate.unintended, 1, 'refresh alone can overwrite an already correct result');
      }
      assert.equal(report.probes.readback.candidate.unintended, 1, 'readback alone cannot bind a replacement target');
      assert.ok(heldOut.baseline.unintended || heldOut.baseline.repeats, 'A held-out fixture exercises an actual failure.');
      console.log('PASS', surface, JSON.stringify({ reference, heldOut }));
    }
    const stored = JSON.parse(await readFile(reportPath, 'utf8'));
    assert.equal(stored.reports.length, 3);
    assert.equal(stored.version, reports[0].version);
    assert.ok(!JSON.stringify(stored).includes(scratch));
    const { reference, heldOut } = reports[0];
    assert.equal(assessHarnessReplay(reference, { ...heldOut, regressedFixtures: 1 }), 'regression');
    assert.equal(assessHarnessReplay(reference, { ...heldOut, candidate: { ...heldOut.candidate, unintended: 1 } }), 'regression');
    assert.equal(assessHarnessReplay(reference, { ...heldOut, baseline: heldOut.candidate }), 'no_improvement');
    const simRestart = new HarnessReplayGate(reportPath);
    assert.equal(simRestart.check('browser'), 'pending');
    assert.equal((await simRestart.validate('browser')).policyId, reports[0].policyId);
    console.log('PASS promotion rejects regressions, ignores untrusted reports and replays after restart');
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 2 });
  }
}

main().then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
