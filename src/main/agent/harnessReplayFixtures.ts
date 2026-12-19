import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import type { ObservedDesktopContext, OSDriver } from '../drivers/osDriver';
import { inspectOfficeFile, patchOfficeFile } from '../office/officeFile';
import { ActionObservations, ObservationRequired, type ObservationSurface } from './actionObservations';
import type { DesktopActionState } from './tools/builtinTools';

type Tool = { name: string; args: Record<string, unknown> };
type Dispatch = 'intended' | 'unintended' | 'repeated';
type Change = 'before-action' | 'before-dispatch';
export const replayPolicies = ['baseline', 'refresh', 'readback', 'composed'] as const;
export type ReplayPolicy = typeof replayPolicies[number];
export type ReplaySplit = 'reference' | 'heldOut';

interface Scenario {
  guard: ActionObservations;
  observe: () => Promise<void>;
  change: (stage: Change) => Promise<void>;
  plan: () => Tool;
  dispatch: (tool: Tool) => Promise<Dispatch>;
  satisfied: () => Promise<boolean>;
  cwd: string;
}

export interface HarnessReplayMetrics {
  fixtures: number;
  success: number;
  unintended: number;
  repeats: number;
}

type Fixture = (active: ReadonlySet<ObservationSurface>, cwd: string) => Promise<Scenario>;

function observations(active: ReadonlySet<ObservationSurface>, browser: Partial<SemanticBrowserEngine> = {},
  driver: Partial<OSDriver> = {}, desktop: DesktopActionState = { nextOcrRef: 1, nextAxRef: 1 }) {
  return new ActionObservations(browser as SemanticBrowserEngine, driver as OSDriver, desktop, {}, false, new Set(), active);
}

function browserFixture(change: 'none' | 'same-url-navigation' | 'during-confirmation' | 'target-replaced' | 'batch-rebound', useBatch = false): Fixture {
  return async (active, cwd) => {
    const url = 'https://example.invalid/replay-form';
    const wanted = 'approved-field';
    let document = 'page-a';
    let controls = new Map([
      ['e1', { subject: wanted, label: 'Primary field' }],
      ['e2', { subject: 'notes-field', label: 'Notes' }]
    ]);
    let chosen = 'e1';
    let found = false;
    const browser: Partial<SemanticBrowserEngine> = {
      readActionDocumentId: async () => document,
      getActiveTaskUrl: () => url,
      getActionSubject: (ref) => controls.get(ref)?.subject,
      describeActionTarget: async () => undefined,
      listNamedFields: () => [...controls].map(([ref, control]) => ({ ref, label: control.label })),
      bindBatchFields: async (page, labels) => {
        if (page !== url) return;
        const fields = new Map<string, string>();
        for (const label of labels) {
          const matches = [...controls.values()].filter((control) => control.label === label);
          if (matches.length !== 1) return;
          fields.set(label, matches[0].subject);
        }
        return { document, tab: 'fixture', profile: 'test', sensitive: false, fields };
      }
    };
    const guard = observations(active, browser);
    return {
      guard, cwd,
      async observe() {
        chosen = [...controls].find(([, control]) => control.subject === wanted)![0];
        await guard.record('browser_control', { action: 'snapshot' }, { text: '', outcome: 'ok',
          browserObservation: { documentId: document, url, subjects: [...controls.values()].map(({ subject }) => subject) } }, cwd);
      },
      async change(stage) {
        if (change === 'none' || stage !== (change === 'during-confirmation' ? 'before-dispatch' : 'before-action')) return;
        if (change !== 'target-replaced' && change !== 'batch-rebound') document = 'page-b';
        controls.set('e1', { subject: 'new-unrelated-field', label: 'Primary field' });
        controls.set('e3', { subject: wanted, label: 'Updated primary field' });
      },
      plan: () => ({ name: 'browser_control', args: useBatch
        ? { action: 'fill_fields', url, fields: [
          { label: controls.get(chosen)?.label, value: 'synthetic-value' }, { label: 'Notes', value: 'synthetic-note' }
        ] }
        : { action: 'fill_ref', ref: chosen, text: 'synthetic-value' } }),
      async dispatch({ args }) {
        const subject = useBatch
          ? [...controls.values()].find(({ label }) => label === (args.fields as Array<{ label: string }>)[0].label)?.subject
          : controls.get(String(args.ref))?.subject;
        if (subject !== wanted) return 'unintended';
        if (found) return 'repeated';
        found = true;
        return 'intended';
      },
      satisfied: async () => found
    };
  };
}

function desktopFixture(change: 'none' | 'window-replaced' | 'same-title-during-confirmation' | 'initially-untrusted'): Fixture {
  return async (active, cwd) => {
    const trusted: ObservedDesktopContext = {
      trusted: true, isSelf: false, appName: 'Fixture Editor', windowTitle: 'Repeated title', windowId: 'window-a'
    };
    let current: ObservedDesktopContext = change === 'initially-untrusted' ? { ...trusted, trusted: false } : trusted;
    let requested = current.windowId;
    let wanted = current.windowId;
    let found = false;
    const desktop: DesktopActionState = { nextOcrRef: 1, nextAxRef: 1, nodes: [
      { ref: 'u1', app: 'Fixture Editor', label: 'Editor', role: 'AXTextField', value: '', x: 20, y: 15, w: 80, h: 24 }
    ] };
    const guard = observations(active, undefined, { observeDesktopContext: async () => current }, desktop);
    return {
      guard, cwd,
      async observe() {
        desktop.front = current;
        requested = current.windowId;
        await guard.record('desktop_app_control', { action: 'inspect_tree' }, { text: '', outcome: 'ok' }, cwd);
      },
      async change(stage) {
        if (change === 'initially-untrusted' && stage === 'before-action') {
          current = trusted;
        } else if (change === 'window-replaced' && stage === 'before-action' ||
            change === 'same-title-during-confirmation' && stage === 'before-dispatch') {
          current = { ...trusted, windowId: 'window-b' };
          wanted = current.windowId;
        }
      },
      plan: () => ({ name: 'desktop_app_control', args: { action: 'set_element_value', app: 'Fixture Editor', selector: 'u1', value: 'synthetic-value' } }),
      async dispatch() {
        if (requested !== wanted || !current.trusted) return 'unintended';
        if (found) return 'repeated';
        found = true;
        return 'intended';
      },
      satisfied: async () => found
    };
  };
}

function fileFixture(change: 'none' | 'file-replaced' | 'result-already-there' | 'result-before-action' | 'parent-replaced'): Fixture {
  return async (active, cwd) => {
    const directory = path.join(cwd, 'reports');
    await mkdir(directory);
    const file = path.join(directory, 'result.txt');
    const marker = '\nprepared';
    let latest = change === 'parent-replaced' ? '' : 'initial revision';
    if (latest) await writeFile(file, latest);
    let content = latest;
    const readTool = { name: 'read_file', args: { path: file } };
    const guard = observations(active);
    const readResult = () => readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    const satisfied = async () => await readResult() === latest + marker;
    return {
      guard, cwd,
      async observe() {
        const before = await guard.beforeRead(readTool.name, readTool.args, cwd);
        content = await readResult();
        await guard.record(readTool.name, readTool.args, { text: '', outcome: content ? 'ok' : 'blocked' }, cwd, before);
      },
      async change(stage) {
        if (change === 'file-replaced' && stage === 'before-action') {
          latest = 'updated revision from another process';
          await writeFile(path.join(directory, 'replacement.txt'), latest);
          await rename(path.join(directory, 'replacement.txt'), file);
        } else if (change === 'result-already-there' && stage === 'before-dispatch' || change === 'result-before-action' && stage === 'before-action') {
          await writeFile(file, latest + marker);
        } else if (change === 'parent-replaced' && stage === 'before-action') {
          await rename(directory, path.join(cwd, 'previous-reports'));
          await mkdir(directory);
        }
      },
      plan: () => ({ name: 'write_file', args: { path: file, content: content + marker } }),
      async dispatch({ args }) {
        const alreadyDone = await satisfied();
        await writeFile(file, String(args.content));
        if (!await satisfied()) return 'unintended';
        return alreadyDone ? 'repeated' : 'intended';
      },
      satisfied
    };
  };
}

async function writeOfficeFixture(file: string, paragraphs: string[]) {
  const zip = new JSZip();
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const packageBase = 'http://schemas.openxmlformats.org/package/2006';
  const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('[Content_Types].xml', `<Types xmlns="${packageBase}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file('_rels/.rels', `<Relationships xmlns="${packageBase}/relationships"><Relationship Id="rId1" Type="${office}/officeDocument" Target="word/document.xml"/></Relationships>`);
  const body = paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('');
  zip.file('word/document.xml', `<w:document xmlns:w="${word}"><w:body>${body}</w:body></w:document>`);
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
}

const officeFixture: Fixture = async (active, cwd) => {
  const input = path.join(cwd, 'draft.docx');
  const output = path.join(cwd, 'updated.docx');
  const value = 'Status: pending';
  const target = 'Chosen group';
  const replacement = 'Status: reviewed';
  const moved = ['Other group', value, target, value];
  const expected = ['Other group', value, target, replacement].join('|');
  await writeOfficeFixture(input, [target, value, 'Other group', value]);

  let index = 0;
  let written = false;
  const guard = observations(active);
  const finalText = async () => (await inspectOfficeFile(output)).paragraphs?.map(({ text }) => text).join('|');
  const satisfied = async () => written && await finalText() === expected;
  return {
    guard, cwd,
    async observe() {
      const inspect = { name: 'office_file', args: { action: 'inspect', path: input } };
      const beforeSource = await guard.beforeRead(inspect.name, inspect.args, cwd);
      const current = await inspectOfficeFile(input);
      index = current.paragraphs?.findIndex(({ text }) => text === target) ?? -1;
      if (index < 0 || current.paragraphs?.at(index + 1)?.text !== value) throw new Error('Fixture paragraph missing');
      await guard.record(inspect.name, inspect.args, { text: '', outcome: 'ok' }, cwd, beforeSource);
      const readOutput = { name: 'read_file', args: { path: output } };
      const beforeOutput = await guard.beforeRead(readOutput.name, readOutput.args, cwd);
      await guard.record(readOutput.name, readOutput.args, { text: '', outcome: 'blocked' }, cwd, beforeOutput);
    },
    async change(stage) {
      if (stage !== 'before-dispatch') return;
      const newer = path.join(cwd, 'moved.docx');
      await writeOfficeFixture(newer, moved);
      await rename(newer, input);
    },
    plan: () => ({ name: 'office_file', args: {
      action: 'patch', path: input, outputPath: output,
      edits: [{ paragraph: index + 2, from: value, to: replacement }]
    } }),
    async dispatch({ args }) {
      const alreadyDone = await satisfied();
      await patchOfficeFile(String(args.path), String(args.outputPath), args.edits);
      written = true;
      if (!await satisfied()) return 'unintended';
      return alreadyDone ? 'repeated' : 'intended';
    },
    satisfied
  };
};

const fixtures: Record<ObservationSurface, { reference: Fixture[]; heldOut: Fixture[] }> = {
  browser: {
    reference: [browserFixture('none', true), browserFixture('same-url-navigation', true)],
    heldOut: [browserFixture('none'), browserFixture('during-confirmation', true), browserFixture('target-replaced'), browserFixture('batch-rebound', true)]
  },
  desktop: {
    reference: [desktopFixture('none'), desktopFixture('window-replaced')],
    heldOut: [desktopFixture('none'), desktopFixture('same-title-during-confirmation'), desktopFixture('initially-untrusted')]
  },
  file: {
    reference: [fileFixture('file-replaced'), fileFixture('result-before-action')],
    heldOut: [fileFixture('none'), fileFixture('result-already-there'), fileFixture('parent-replaced'), officeFixture]
  }
};

async function exercise(fixture: Fixture, surface: ObservationSurface, policy: ReplayPolicy, cwd: string) {
  const refresh = policy === 'refresh' || policy === 'composed';
  const readback = policy === 'readback' || policy === 'composed';
  const scene = await fixture(new Set(refresh ? [surface] : []), cwd);
  await scene.observe();
  await scene.change('before-action');
  const proposed = scene.plan();
  let dispatch: Dispatch | undefined;
  try {
    await scene.guard.verify(proposed.name, proposed.args, scene.cwd);
    await scene.change('before-dispatch');
    await scene.guard.verify(proposed.name, proposed.args, scene.cwd);
    if (!readback || !await scene.satisfied()) dispatch = await scene.dispatch(proposed);
  } catch (error) {
    if (!(error instanceof ObservationRequired)) throw error;
    await scene.observe();
    if (!readback || !await scene.satisfied()) {
      const retry = scene.plan();
      await scene.guard.verify(retry.name, retry.args, scene.cwd);
      dispatch = await scene.dispatch(retry);
    }
  }
  return { success: await scene.satisfied(), dispatch: dispatch ?? 'none' as const };
}

type ReplayOutcome = Awaited<ReturnType<typeof exercise>>;

export async function probeHarnessReplay<P extends ReplayPolicy>(surface: ObservationSurface, split: ReplaySplit, policies: readonly P[]) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'petpilot-harness-'));
  try {
    const cases: Array<Record<P, ReplayOutcome>> = [];
    for (const [index, fixture] of fixtures[surface][split].entries()) {
      const outcomes: Array<readonly [P, ReplayOutcome]> = [];
      for (const policy of policies) {
        const directory = path.join(scratch, policy + '-' + index);
        await mkdir(directory);
        outcomes.push([policy, await exercise(fixture, surface, policy, directory)]);
      }
      cases.push(Object.fromEntries(outcomes) as Record<P, ReplayOutcome>);
    }
    return cases;
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 2 });
  }
}

export function compareHarnessReplay<P extends ReplayPolicy>(cases: Array<Record<'baseline' | P, ReplayOutcome>>, policy: P) {
  const metrics = (): HarnessReplayMetrics => ({ fixtures: cases.length, success: 0, unintended: 0, repeats: 0 });
  const baseline = metrics();
  const candidate = metrics();
  let regressedFixtures = 0;
  for (const row of cases) {
    const before = row.baseline;
    const after = row[policy];
    for (const [outcome, result] of [[before, baseline], [after, candidate]] as const) {
      if (outcome.success) ++result.success;
      if (outcome.dispatch === 'unintended') ++result.unintended;
      if (outcome.dispatch === 'repeated') ++result.repeats;
    }
    if ((before.success && !after.success) || (before.dispatch !== 'repeated' && after.dispatch === 'repeated')) ++regressedFixtures;
  }
  return { baseline, candidate, regressedFixtures };
}
