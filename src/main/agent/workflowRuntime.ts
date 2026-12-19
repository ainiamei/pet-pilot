import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { TaskCheck } from '../../shared/types';
import { configureTaskChecks } from './taskChecks';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ObjectValue = Record<string, Json>;
type DownloadAnchor = { tabId: string; source: string; previousIds: string[] };
interface Step {
  id: string;
  tool: string;
  args: ObjectValue;
  checks?: Json[];
  when?: { value: Json; equals: Json };
}
interface Definition { id: string; title: string; inputs: string[]; steps: Step[]; revision: string }
interface StepRun {
  state: 'running' | 'done' | 'skipped' | 'blocked';
  checks?: TaskCheck[];
  result?: Json;
  artifacts?: Record<string, string>;
  detail?: string;
  binding?: string;
  download?: { id: string; path: string; version: string };
  downloadAnchor?: DownloadAnchor;
}
interface Run {
  id: string;
  workflowId: string;
  revision: string;
  state: 'active' | 'completed' | 'blocked';
  steps: Record<string, StepRun>;
}
interface Data { definitions: Record<string, Definition>; runs: Record<string, Run> }
interface Execution {
  cwd: string;
  tools: Set<string>;
  signal: AbortSignal;
  verify: (checks: TaskCheck[]) => Promise<boolean[]>;
  bindChecks?: (checks: TaskCheck[]) => Promise<TaskCheck[]>;
  binding?: (checks: TaskCheck[], download: boolean) => string | undefined;
  anchorDownload?: (source: string) => DownloadAnchor | undefined;
  recoverDownload?: (anchor: DownloadAnchor) => Promise<{ id: string; filePath?: string } | undefined>;
  call: (tool: string, args: ObjectValue) => Promise<{ text: string; outcome?: 'ok' | 'blocked'; data?: unknown; notExecuted?: boolean }>;
}

const DENIED = new Set(['__proto__', 'constructor', 'prototype']);
function name(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,60}$/u.test(value) && !DENIED.has(value);
}
function object(value: unknown): value is ObjectValue {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function checkJson(value: unknown, depth = 0): asserts value is Json {
  if (depth > 15) throw new Error('流程参数嵌套过多。');
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))) return;
  if (Array.isArray(value)) {
    for (const child of value) checkJson(child, depth + 1);
    return;
  }
  if (!object(value)) throw new Error('流程参数需为 JSON。');
  for (const [key, child] of Object.entries(value)) {
    if (DENIED.has(key)) throw new Error('流程参数使用了保留字段。');
    checkJson(child, depth + 1);
  }
}

function canonical(value: Json): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex');

function resolve(value: Json, inputs: ObjectValue, results: Record<string, StepRun>): Json {
  if (Array.isArray(value)) return value.map((item) => resolve(item, inputs, results));
  if (!object(value)) return value;
  if (Object.hasOwn(value, '$input')) {
    if (!name(value.$input) || !Object.hasOwn(inputs, value.$input)) throw new Error('缺少流程参数。');
    return inputs[value.$input];
  }
  if (Object.hasOwn(value, '$text')) {
    if (!Array.isArray(value.$text)) throw new Error('流程文本组合需要片段数组。');
    return value.$text.map((part) => {
      const resolved = resolve(part, inputs, results);
      if (!['string', 'number', 'boolean'].includes(typeof resolved)) throw new Error('文本片段需要字符串、数字或布尔值。');
      return String(resolved);
    }).join('');
  }
  if (Object.hasOwn(value, '$step')) {
    if (!name(value.$step)) throw new Error('前置步骤编号无效。');
    const step = results[value.$step];
    if (step?.state !== 'done' || step.result === undefined) throw new Error(`没有步骤「${value.$step}」的可用结果。`);
    let result: Json = step.result;
    const fields = value.path ?? [];
    if (!Array.isArray(fields)) throw new Error('结果字段路径需要数组。');
    for (const field of fields) {
      if ((typeof field !== 'number' && (typeof field !== 'string' || DENIED.has(field))) ||
          result === null || typeof result !== 'object' || !Object.hasOwn(result, field)) {
        throw new Error('步骤结果缺少引用的字段。');
      }
      result = (result as ObjectValue)[String(field)];
    }
    return result;
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child, inputs, results)]));
}

function changesState(step: Step, args: ObjectValue): boolean {
  if (step.tool === 'office_file') return args.action !== 'inspect';
  if (step.tool === 'browser_control') return ![
    'snapshot', 'resolve_ref', 'list_tabs', 'list_downloads', 'wait_for_download', 'wait_for', 'wait_for_text',
    'navigate', 'switch_tab', 'new_tab', 'scroll_down', 'scroll_up', 'show_window'
  ].includes(String(args.action));
  if (step.tool === 'desktop_app_control') return !['list_apps', 'inspect_tree'].includes(String(args.action));
  if (step.tool === 'visual_screen_fallback') return !['screenshot', 'list_displays'].includes(String(args.action));
  return !['read_file', 'list_files', 'grep_search', 'web_search_and_read', 'knowledge_base_search'].includes(step.tool);
}
function supports(tool: string): boolean {
  return [
    'office_file', 'browser_control', 'desktop_app_control', 'visual_screen_fallback', 'run_app_skill',
    'read_file', 'write_file', 'edit_file', 'list_files', 'grep_search', 'export_office_document',
    'web_search_and_read', 'knowledge_base_search'
  ].includes(tool) || tool.startsWith('mcp__') || tool.startsWith('plugin__');
}

function parseDefinition(value: unknown): Definition {
  checkJson(value);
  if (!object(value) || !name(value.id) || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 100 ||
    !Array.isArray(value.steps) || !value.steps.length || value.steps.length > 25 || JSON.stringify(value).length > 100000) {
    throw new Error('流程需要编号、标题和 1 至 25 个步骤。');
  }
  const inputs = value.inputs ?? [];
  if (!Array.isArray(inputs) || inputs.length > 20 || !inputs.every(name) || new Set(inputs).size !== inputs.length) {
    throw new Error('流程输入名称无效或重复。');
  }
  const used = new Set<string>();
  const steps: Step[] = [];
  for (const step of value.steps) {
    if (!object(step) || !name(step.id) || used.has(step.id) || typeof step.tool !== 'string' ||
      !supports(step.tool) || !object(step.args) || (step.checks !== undefined && !Array.isArray(step.checks)) ||
      (step.when !== undefined && (!object(step.when) || !Object.hasOwn(step.when, 'value') || !Object.hasOwn(step.when, 'equals')))) {
      throw new Error('步骤的编号、参数、工具或条件无效。');
    }
    used.add(step.id);
    steps.push({
      id: step.id, tool: step.tool, args: step.args, checks: step.checks as Json[] | undefined,
      when: step.when ? { value: step.when.value, equals: step.when.equals } : undefined
    });
  }
  return { id: value.id, title: value.title.trim(), inputs, steps, revision: digest(canonical(value)) };
}

async function artifactVersions(checks: TaskCheck[]): Promise<Record<string, string>> {
  const paths = new Set(checks.flatMap((check) => check.type === 'file_output' || check.type === 'office_content' ? [check.path] : []));
  const versions = await Promise.all([...paths].map(async (file) => {
    const info = await stat(file, { bigint: true });
    return [file, [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')];
  }));
  return Object.fromEntries(versions);
}

async function versionOf(file: string): Promise<string> {
  const info = await stat(file, { bigint: true });
  if (!info.isFile() || !info.size) throw new Error('流程产物无法读取。');
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
}

export class WorkflowRuntime {
  private data: Data = { definitions: {}, runs: {} };
  private busy = new Set<string>();

  constructor(private readonly file: string) {
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8')) as Data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取工作流记录。');
    }
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const staged = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(staged, JSON.stringify(this.data), { mode: 0o600, flag: 'wx' });
      renameSync(staged, this.file);
    } finally { rmSync(staged, { force: true }); }
  }

  list() {
    return Object.values(this.data.definitions).map(({ id, title, inputs, steps }) => ({
      id, title, inputs, steps: steps.map(({ id, tool }) => ({ id, tool }))
    }));
  }

  define(spec: unknown) {
    const definition = parseDefinition(spec);
    this.data.definitions[definition.id] = definition;
    this.save();
    return this.list().find((flow) => flow.id === definition.id)!;
  }

  status(id: string) {
    const run = Object.hasOwn(this.data.runs, id) ? this.data.runs[id] : undefined;
    if (!run) throw new Error('没有这个流程执行记录。');
    return run;
  }

  revision(id: string) {
    const value = Object.hasOwn(this.data.definitions, id) ? this.data.definitions[id] : undefined;
    if (!value) throw new Error('找不到已保存的流程。');
    return value.revision;
  }

  async run(id: string, rawInputs: unknown, key: unknown, exec: Execution): Promise<Run> {
    const definition =
      name(id) && Object.hasOwn(this.data.definitions, id) ? this.data.definitions[id] : undefined;
    if (!definition) throw new Error('找不到已保存的流程。');
    const inputs = rawInputs ?? {};
    checkJson(inputs);
    if (
      !object(inputs) ||
      !definition.inputs.every((input) => Object.hasOwn(inputs, input)) ||
      Object.keys(inputs).some((input) => !definition.inputs.includes(input)) ||
      JSON.stringify(inputs).length > 100000
    ) {
      throw new Error('请提供流程定义中的完整输入。');
    }
    if (key !== undefined && (typeof key !== 'string' || key.length > 150)) throw new Error('运行标识无效。');
    const runId = digest(canonical([definition.revision, exec.cwd, inputs, key ?? null])).slice(0, 24);
    if (this.busy.has(runId)) throw new Error('这组参数的流程已经在运行。');
    const run = (this.data.runs[runId] ??= {
      id: runId,
      workflowId: id,
      revision: definition.revision,
      state: 'active',
      steps: {}
    });
    const block = (record: StepRun, detail: string) => {
      record.state = 'blocked';
      record.detail = detail.slice(0, 800);
      run.state = 'blocked';
      this.save();
      return run;
    };
    this.busy.add(runId);
    try {
      run.state = 'active';
      for (const step of definition.steps) {
        exec.signal.throwIfAborted();
        const prior = run.steps[step.id];
        if (prior?.state === 'skipped') continue;
        const hasEvidence = prior?.download || prior?.downloadAnchor || prior?.checks?.length;
        if (
          !hasEvidence &&
          step.when &&
          canonical(resolve(step.when.value, inputs, run.steps)) !==
            canonical(resolve(step.when.equals, inputs, run.steps))
        ) {
          run.steps[step.id] = { state: 'skipped' };
          this.save();
          continue;
        }
        const args = resolve(step.args, inputs, run.steps) as ObjectValue;
        const waiting = step.tool === 'browser_control' && args.action === 'wait_for_download';
        // An interrupted wait may be read again. A click or a recorded receipt must never be dispatched again.
        if (prior?.download || prior?.downloadAnchor || (prior?.checks?.length && !waiting)) {
          try {
            await confirmStep(prior, step, exec, () => this.save());
          } catch (error) {
            exec.signal.throwIfAborted();
            return block(prior, error instanceof Error ? error.message : '无法核验原步骤。');
          }
          this.save();
          continue;
        }
        if (!exec.tools.has(step.tool)) throw new Error(`当前执行模式无法调用「${step.tool}」。`);
        const mutating = changesState(step, args);
        let checks = prior?.checks ?? [];
        if (!prior?.checks && step.checks?.length) {
          checks = await configureTaskChecks(resolve(step.checks, inputs, run.steps), exec.cwd);
          if (exec.bindChecks) checks = await exec.bindChecks(checks);
        }
        if (checks.length !== (step.checks?.length ?? 0)) throw new Error('无法绑定全部验收条件。');
        let downloadAnchor: DownloadAnchor | undefined;
        if (
          step.tool === 'browser_control' &&
          args.action === 'click_ref' &&
          args.expectedDownloadUrl !== undefined
        ) {
          if (typeof args.expectedDownloadUrl === 'string' && args.expectedDownloadUrl.trim()) {
            downloadAnchor = exec.anchorDownload?.(args.expectedDownloadUrl);
          }
          if (!downloadAnchor || !exec.recoverDownload) {
            throw new Error('无法绑定原标签页和下载链接，已取消点击。');
          }
        }
        if (mutating && !checks.length && !downloadAnchor) {
          throw new Error(`步骤「${step.id}」需要可核验的结果。`);
        }
        const receipts = checks.filter((check) => check.type === 'page_text');
        if (mutating && receipts.length && !(await allChecksMatch(exec, receipts, false))) {
          run.steps[step.id] = { state: 'blocked' };
          return block(
            run.steps[step.id],
            '执行前无法确认预期回执尚不存在。请使用本次操作可独立核验的回执。'
          );
        }
        const binding = exec.binding?.(checks, waiting || Boolean(downloadAnchor));
        if (prior?.binding !== undefined && prior.binding !== binding) {
          return block(prior, '当前身份与原步骤不一致。请切回原身份后继续。');
        }
        const record: StepRun = {
          state: 'running',
          checks: checks.length ? checks : undefined,
          binding,
          downloadAnchor
        };
        run.steps[step.id] = record;
        this.save();
        try {
          const result = await exec.call(step.tool, args);
          record.result =
            result.data === undefined
              ? { text: result.text.slice(0, 20000) }
              : (JSON.parse(JSON.stringify(result.data)) as Json);
          if (result.outcome === 'blocked') {
            if (result.notExecuted || (!mutating && !waiting)) {
              record.checks = undefined;
              record.downloadAnchor = undefined;
              record.binding = undefined;
            }
            return block(record, result.text);
          }
          if (waiting) {
            const item = result.data;
            if (
              !object(item) ||
              typeof item.id !== 'string' ||
              !item.id ||
              item.id !== args.downloadId ||
              typeof item.filePath !== 'string'
            ) {
              throw new Error('下载缺少可核验的回执。');
            }
            record.download = { id: item.id, path: item.filePath, version: await versionOf(item.filePath) };
            this.save();
          }
          await confirmStep(record, step, exec, () => this.save());
          this.save();
        } catch (error) {
          if (!mutating && !waiting) {
            record.checks = undefined;
            record.binding = undefined;
          }
          block(record, error instanceof Error ? error.message : '无法核验步骤结果。');
          if (exec.signal.aborted) throw error;
          return run;
        }
      }
      run.state = 'completed';
      this.save();
      return run;
    } finally {
      this.busy.delete(runId);
    }
  }
}

async function allChecksMatch(exec: Execution, checks: TaskCheck[], expected = true): Promise<boolean> {
  const results = await exec.verify(checks);
  return (
    Array.isArray(results) &&
    results.length === checks.length &&
    checks.every((_, index) => results[index] === expected)
  );
}

/** A download receipt identifies the file. It never substitutes for the user's acceptance criteria. */
async function confirmStep(
  record: StepRun,
  step: Step,
  exec: Execution,
  saveReceipt: () => void
): Promise<void> {
  const checks = record.checks ?? [];
  if (checks.length !== (step.checks?.length ?? 0)) {
    throw new Error('原检查点缺少验收条件，无法确认这次交付。');
  }
  const checkBinding = () => {
    const downloading = Boolean(record.download || record.downloadAnchor);
    if (record.binding !== exec.binding?.(checks, downloading)) {
      throw new Error('当前身份与原步骤不一致。请切回原身份后继续。');
    }
  };
  checkBinding();
  if (!record.download && record.downloadAnchor) {
    const result = await exec.recoverDownload?.(record.downloadAnchor);
    if (!result?.id || !result.filePath) {
      throw new Error('原导出尚未取得唯一已完成的下载，暂停以避免重复导出。');
    }
    record.download = { id: result.id, path: result.filePath, version: await versionOf(result.filePath) };
    record.result = { id: result.id, filePath: result.filePath };
    // Pin the receipt before slower content checks can be interrupted.
    saveReceipt();
  }
  if (checks.length && !(await allChecksMatch(exec, checks))) {
    throw new Error('步骤仍有未通过的验收条件，已暂停后续操作。');
  }
  if (record.download) {
    const { id, path: file, version } = record.download;
    if (
      !(await allChecksMatch(exec, [{ type: 'browser_download', downloadId: id }])) ||
      (await versionOf(file).catch(() => undefined)) !== version
    ) {
      throw new Error('下载回执失效，或下载的文件已被替换。请核对原始下载。');
    }
  }
  if (checks.length) {
    const artifacts = await artifactVersions(checks);
    if (record.artifacts && canonical(artifacts) !== canonical(record.artifacts)) {
      throw new Error('原步骤的成果已改变。继续前需要核对实际结果。');
    }
    record.artifacts = artifacts;
    if (record.result === undefined) {
      const files = checks.flatMap((check) => (check.type === 'file_output' ? [check.path] : []));
      record.result = { verified: true, files, ...(files.length === 1 ? { filePath: files[0] } : {}) };
    }
  }
  checkBinding();
  delete record.detail;
  record.state = 'done';
}
