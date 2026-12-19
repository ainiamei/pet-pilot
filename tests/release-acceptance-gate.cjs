const assert = require('node:assert/strict');
const { appendFileSync, readFileSync } = require('node:fs');
const path = require('node:path');

const { verifyReleaseCases } = require('./release-case-evidence.cjs');

const expected = [
  { directory: 'mac-arm64', platform: 'darwin', arch: 'arm64' },
  { directory: 'win-x64', platform: 'win32', arch: 'x64' }
];
const reports = expected.map(({ directory }) =>
  JSON.parse(
    readFileSync(path.join('reports', 'packaged-acceptance-' + directory, 'packaged-acceptance.json'), 'utf8')
  )
);
const rows = reports.map(({ platform, arch, summary }) => {
  const rate = Number.isFinite(summary.autonomousCompletionRate)
    ? (summary.autonomousCompletionRate * 100).toFixed(1) + '%'
    : '—';
  return `| ${platform} ${arch} | ${rate} | ${summary.falseCompletions} | ${summary.takeover} | ${summary.taskP95Ms ?? '—'} | ${summary.duplicateSubmissions} |`;
});
const summary = [
  '| Platform | Autonomous | False completion | Takeovers | Task P95 (ms) | Repeat submissions |',
  '| --- | ---: | ---: | ---: | ---: | ---: |',
  ...rows
].join('\n');
console.log(summary);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
assert.equal(process.env.PACKAGE_JOBS_RESULT, 'success');
assert.match(process.env.EXPECTED_COMMIT ?? '', /^[a-f0-9]{40}$/);
for (const [index, report] of reports.entries()) {
  assert.equal(report.platform, expected[index].platform);
  assert.equal(report.arch, expected[index].arch);
  assert.equal(report.commit, process.env.EXPECTED_COMMIT);
  assert.equal(report.version, require('../package.json').version);
  assert.equal(report.status, 'passed');
  verifyReleaseCases(report, process.env.RELEASE_CASES);
  assert.ok(report.summary.taskAttempts > 0);
  assert.equal(report.summary.falseCompletions, 0);
  assert.equal(report.summary.duplicateSubmissions, 0);
  if (process.env.REQUIRE_DISTRIBUTION === 'true') assert.equal(report.distribution, true);
}
assert.deepEqual(
  reports[0].cases
    .filter(({ task }) => task)
    .map(({ id }) => id)
    .sort(),
  reports[1].cases
    .filter(({ task }) => task)
    .map(({ id }) => id)
    .sort()
);
