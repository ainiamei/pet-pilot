import { createHash, randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import type { TaskCheck } from '../../shared/types';
import { configureTaskChecks } from './taskChecks';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ObjectValue = Record<string, Json>;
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

  async run(id: string, rawInputs: unknown, key: unknown, exec: Execution): Promise<Run> {
    const definition = name(id) && Object.hasOwn(this.data.definitions, id) ? this.data.definitions[id] : undefined;
    if (!definition) throw new Error('找不到已保存的流程。');
    const inputs = rawInputs ?? {};
    checkJson(inputs);
    if (!object(inputs) || !definition.inputs.every((input) => Object.hasOwn(inputs, input)) ||
      Object.keys(inputs).some((input) => !definition.inputs.includes(input)) || JSON.stringify(inputs).length > 100000) {
      throw new Error('请提供流程定义中的完整输入。');
    }
    if (key !== undefined && (typeof key !== 'string' || key.length > 150)) throw new Error('运行标识无效。');
    const runId = digest(canonical([definition.revision, exec.cwd, inputs, key ?? null])).slice(0, 24);
    if (this.busy.has(runId)) throw new Error('这组参数的流程已经在运行。');
    const run = this.data.runs[runId] ??= {
      id: runId, workflowId: id, revision: definition.revision, state: 'active', steps: {}
    };
    const verified = async (checks: TaskCheck[]) => (await exec.verify(checks)).every(Boolean);
    this.busy.add(runId);
    try {
      run.state = 'active';
      for (const step of definition.steps) {
        exec.signal.throwIfAborted();
        const prior = run.steps[step.id];
        if (prior?.state === 'skipped') continue;
        if (prior?.checks?.length) {
          const filesMatch = !prior.artifacts ||
            await artifactVersions(prior.checks).then((files) => canonical(files) === canonical(prior.artifacts!)).catch(() => false);
          if (filesMatch && await verified(prior.checks)) {
            prior.state = 'done';
            prior.artifacts = await artifactVersions(prior.checks);
            if (prior.result === undefined) {
              const outputs = prior.checks.flatMap((check) => check.type === 'file_output' ? [check.path] : []);
              prior.result = { verified: true, files: outputs, ...(outputs.length === 1 ? { filePath: outputs[0] } : {}) };
            }
            this.save();
            continue;
          }
          run.state = 'blocked';
          prior.state = 'blocked';
          prior.detail = '上一轮效果未核实，或成果已改变。继续前需要核对实际结果。';
          this.save();
          return run;
        }
        if (!exec.tools.has(step.tool)) throw new Error(`当前执行模式无法调用「${step.tool}」。`);
        if (step.when && canonical(resolve(step.when.value, inputs, run.steps)) !== canonical(resolve(step.when.equals, inputs, run.steps))) {
          run.steps[step.id] = { state: 'skipped' };
          this.save();
          continue;
        }
        const args = resolve(step.args, inputs, run.steps) as ObjectValue;
        const mutating = changesState(step, args);
        const checks = step.checks?.length ? await configureTaskChecks(resolve(step.checks, inputs, run.steps), exec.cwd) : [];
        if (mutating && !checks.length) throw new Error(`步骤「${step.id}」需要可核验的结果。`);
        const record: StepRun = { state: 'running', checks: mutating ? checks : undefined };
        run.steps[step.id] = record;
        this.save();
        try {
          const result = await exec.call(step.tool, args);
          record.result = result.data === undefined ? { text: result.text.slice(0, 20000) } :
            JSON.parse(JSON.stringify(result.data)) as Json;
          if (result.outcome === 'blocked' || (checks.length && !await verified(checks))) {
            record.state = 'blocked';
            if (result.notExecuted) record.checks = undefined;
            record.detail = result.text.slice(0, 800);
            run.state = 'blocked';
            this.save();
            return run;
          }
          record.state = 'done';
          if (record.checks?.length) record.artifacts = await artifactVersions(record.checks);
          this.save();
        } catch (error) {
          record.detail = (error as Error).message;
          record.state = 'blocked';
          run.state = 'blocked';
          this.save();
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
