import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { FileOutputCheck, RequirementResult, SourceBaseline } from '../../shared/types';
import { captureFileVersion, sourceFileName } from '../store/fileVersionGuard';
import { trackedRepairSource } from './repairSnapshot';
import { sourceFile, type SourceObligations } from './sourceIntent';
import { sourceSyntax } from './sourceSyntax';
import { fileVersion } from './taskChecks';
import { assertTaskPath } from './taskPath';

export { sourceObligations, type SourceObligations } from './sourceIntent';

const maxBytes = 2 * 1024 * 1024;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

function read(workspace: string, proof: FileOutputCheck, before: boolean) {
  const file = proof.path;
  const relative = sourceFileName(workspace, file);
  if (
    !relative ||
    !sourceFile(relative) ||
    !trackedRepairSource(relative.split('/').join(path.sep)) ||
    /(?:^|\/)(?:fixtures?|testdata|__snapshots__|__mocks__|mocks?|generated|examples?)(?:\/|$)|(?:\.config|\.generated)\./iu.test(
      relative
    )
  )
    return;
  assertTaskPath(workspace, file);
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return before && proof.baseline === null ? { relative, body: '' } : undefined;
  if (before && fileVersion(info) !== proof.baseline) return;
  const chunks: Buffer[] = [];
  const version = captureFileVersion(
    file,
    { realPath: path.join(realpathSync.native(workspace), relative), maxBytes, chunks },
    info
  );
  if (
    !version.exists ||
    (!before && (proof.content?.sha256 !== version.digest || proof.content?.bytes !== version.size))
  )
    return;
  const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r\n/g, '\n');
  if (!body.includes('\0')) return { relative, body };
}

function stamp(proof: FileOutputCheck, baseline: Omit<SourceBaseline, 'stamp'>) {
  return digest(
    JSON.stringify([
      proof.path,
      proof.baseline,
      baseline.code,
      baseline.suite,
      baseline.tests,
      baseline.testBodies,
      baseline.returned,
      baseline.replacement
    ])
  );
}

type Target = SourceObligations['expected'][number];
function applies(rule: Target, file: string) {
  return !rule.path || path.relative(rule.path, file) === '';
}

// Project every replacement against the original text, never the product
// of another replacement. Missing, duplicated or overlapping spans fail.
function projectedCode(file: string, body: string, targets: Target[]) {
  const edits = targets
    .map(({ before, after }) => ({ at: before ? body.indexOf(before) : -1, before, after }))
    .sort((a, b) => b.at - a.at);
  let expected = body;
  let boundary = body.length;
  for (const { before, after, at } of edits) {
    if (!before || at < 0 || at + before.length > boundary || body.lastIndexOf(before) !== at) return;
    expected = expected.slice(0, at) + after + expected.slice(at + before.length);
    boundary = at;
  }
  return digest(JSON.stringify([targets, sourceSyntax(file, expected).code]));
}

/** Capture only the first preflight of an actual write. Never store file text
 * or read model-declared checks as evidence of a modification. */
export function captureSourceBaseline(
  plan: SourceObligations,
  workspace: string,
  proof: FileOutputCheck
): SourceBaseline | undefined {
  try {
    const initial = read(workspace, proof, true);
    if (!initial) return;
    const { relative, body } = initial;
    const { code, suite, names, values, testBodies } = sourceSyntax(relative, body);
    if (names.length > 2048) return;
    const baseline: Omit<SourceBaseline, 'stamp'> = {
      code: digest(code),
      suite,
      tests: names.map(digest),
      testBodies: plan.preserveTests ? testBodies?.map(digest) : undefined,
      returned: values.length === 1 ? digest(values[0]) : undefined
    };
    const targets = plan.expected.filter((rule) => rule.kind === 'replace' && applies(rule, proof.path));
    if (targets.length) baseline.replacement = projectedCode(relative, body, targets);
    return { ...baseline, stamp: stamp(proof, baseline) };
  } catch {
    return;
  }
}

function canonicalLiteral(value: string) {
  if (!value.startsWith('{') && !value.startsWith('[')) return value;
  return sourceSyntax('literal.js', 'module.exports = ' + value + ';').values[0];
}

function resultMatches(target: Target, baseline: SourceBaseline, syntax: ReturnType<typeof sourceSyntax>) {
  const expected = canonicalLiteral(target.after);
  const before = target.before && canonicalLiteral(target.before);
  return (
    syntax.values.length === 1 &&
    syntax.values[0] === expected &&
    baseline.returned !== digest(expected) &&
    (!before || baseline.returned === digest(before))
  );
}

/** Require a named pass in the current runner's report. Exit code, shell
 * command echoes, comments, skips and duplicate titles cannot prove coverage. */
function passedTitles(report: string) {
  const titles = new Map<string, number>();
  for (const line of report.split(/\r?\n/u)) {
    const pass = /^\s*(?:ok\s+\d+\s*-\s*|[✔✓]\s+|--- PASS:\s+)(.+?)\s*$/u.exec(line);
    if (!pass || /#\s*(?:skip|todo)\b/iu.test(line)) continue;
    const name = pass[1].replace(/\s+(?:\([\d.]+\s*m?s\)|[\d.]+\s*m?s)$/u, '').trim();
    titles.set(name, (titles.get(name) ?? 0) + 1);
  }
  return titles;
}

export function assessSourceObligations(
  plan: SourceObligations,
  workspace: string,
  outputs: readonly FileOutputCheck[],
  verified: ReadonlySet<string>,
  testOutput?: string
): RequirementResult[] {
  const changes = new Set<string>();
  const added: string[] = [];
  let preserved = true;
  const matched = new Set<Target>();
  const occurrences = new Map<string, number>();
  for (const output of outputs) {
    const before = output.sourceBaseline;
    if (
      !before ||
      !verified.has(output.path) ||
      !Array.isArray(before.tests) ||
      before.stamp !== stamp(output, before)
    )
      continue;
    try {
      const current = read(workspace, output, false);
      if (!current) continue;
      const syntax = sourceSyntax(current.relative, current.body);
      if (!syntax.code || before.code === digest(syntax.code)) continue;
      if (syntax.suite || before.suite) {
        for (const name of syntax.names) occurrences.set(name, (occurrences.get(name) ?? 0) + 1);
        const fresh = new Set(syntax.names.map(digest));
        const keptNames = before.tests.every((title) => fresh.has(title));
        if (plan.preserveTests) {
          const bodies = new Set(syntax.testBodies?.map(digest));
          if (
            !keptNames ||
            fresh.size !== syntax.names.length ||
            (syntax.testBodies && !before.testBodies?.every((body) => bodies.has(body)))
          )
            preserved = false;
        }
        if (fresh.size > before.tests.length && keptNames) {
          const previous = new Set(before.tests);
          added.push(...syntax.names.filter((name) => name && !previous.has(digest(name))));
        }
      } else if (
        !plan.targets.length ||
        plan.targets.some((file) => path.relative(file, output.path) === '')
      ) {
        changes.add(output.path);
        const targets = plan.expected.filter((rule) => applies(rule, output.path));
        const replacements = targets.filter((rule) => rule.kind === 'replace');
        if (before.replacement === digest(JSON.stringify([replacements, syntax.code])))
          for (const rule of replacements) matched.add(rule);
        for (const rule of targets)
          if (rule.kind === 'return' && resultMatches(rule, before, syntax)) matched.add(rule);
      }
    } catch {
      // A missing, replaced, unparseable or oversized file provides no proof.
    }
  }
  const rows: RequirementResult[] = [];
  function check(label: string, passed: boolean, detail: string) {
    rows.push(passed ? { label, passed } : { label, passed, detail });
  }
  if (plan.implementation) {
    const missing = plan.targets.filter(
      (file) => ![...changes].some((name) => path.relative(name, file) === '')
    );
    check(
      '修改功能源码',
      changes.size > 0 && missing.length === 0,
      missing.length
        ? '尚未核验源码修改 ' + missing.map((file) => path.relative(workspace, file)).join('、')
        : '未核验到本轮有效源码改动。仅修改文档、注释或测试无法交付功能。'
    );
  }
  for (const [index, rule] of plan.expected.entries()) {
    check(
      (rule.kind === 'return' ? '核对指定返回值' : '核对指定源码替换') +
        (plan.expected.length > 1 ? ' ' + (index + 1) : ''),
      matched.has(rule),
      '未确认指定修改已落实到源码，请核对原始要求和最终文件。'
    );
  }
  if (plan.tests) {
    check(
      '补写测试用例',
      preserved && added.length > 0,
      preserved
        ? '未核验到新增的具名测试与断言。仅运行已有测试不算新增用例。'
        : '原测试缺失、重名或内容有变动，无法确认保留了原有用例。'
    );
    if (testOutput !== undefined) {
      const titles = passedTitles(testOutput);
      const unverified = added.filter((title) => titles.get(title) !== 1 || occurrences.get(title) !== 1);
      check(
        '执行新增测试用例',
        preserved && added.length > 0 && !unverified.length,
        !preserved
          ? '先确认旧用例保持有效，再核对新增用例。'
          : unverified.length
            ? '本轮测试记录未能唯一确认通过 ' +
              unverified
                .slice(0, 4)
                .map((title) => title.slice(0, 80))
                .join('、')
            : '尚无可核对的新增用例。'
      );
    }
  }
  return rows;
}
