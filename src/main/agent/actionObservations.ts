import { lstatSync, realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FileOutputCheck } from '../../shared/types';
import { browserOrigin } from './harnessMemory';
import { classifyHarnessTool, type HarnessEvidence } from './harnessEvidence';
import type { SemanticBrowserEngine } from '../drivers/browserEngine';
import { isDocumentFormat, resolveOfficeOutputPath } from '../export/documentExporter';
import { desktopControlRef, type OSDriver, type ObservedDesktopContext } from '../drivers/osDriver';
import type { DesktopActionState, ToolExecutionOutput } from './tools/builtinTools';
import { sameDesktopWindow, type VisualActionState } from './tools/visualControl';

export type ObservationSurface = 'browser' | 'desktop' | 'file';

export class ObservationRequired extends Error {
  constructor(readonly surface: ObservationSurface, message: string) {
    super(message);
  }
}

export function recoveryTools(surface: ObservationSurface): readonly string[] {
  if (surface === 'browser') return ['browser_control'];
  if (surface === 'desktop') return ['desktop_app_control'];
  return ['read_file', 'office_file'];
}

export function isRecoveryRead(surface: ObservationSurface, tool: string, args: Record<string, unknown>): boolean {
  if (!recoveryTools(surface).includes(tool)) return false;
  if (surface === 'browser') return args.action === 'snapshot';
  if (surface === 'desktop') return args.action === 'inspect_tree';
  return tool === 'read_file' || args.action === 'inspect';
}

function fileTargets(name: string, args: Record<string, unknown>, cwd: string): string[] {
  if (name === 'export_office_document' && isDocumentFormat(args.format)) {
    return [resolveOfficeOutputPath(args.outputPath, args.format, cwd)];
  }
  const candidates = name === 'office_file' || name === 'table_aggregate' ? [args.path, args.outputPath]
    : ['write_file', 'edit_file'].includes(name) ? [args.path] : [args.outputPath];
  return [...new Set(candidates.flatMap((value) => typeof value === 'string' && value.trim() ? [path.resolve(cwd, value.trim())] : []))];
}

async function fileIdentity(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file, { bigint: true });
    if (!info.isFile()) return;
    return [await realpath(file), info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
    let parent = path.dirname(file);
    while (true) {
      try {
        const resolved = await realpath(parent);
        const info = await stat(parent, { bigint: true });
        return info.isDirectory() ? `absent:${resolved}:${info.dev}:${info.ino}` : undefined;
      } catch (cause) {
        const next = path.dirname(parent);
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' || next === parent) return;
        parent = next;
      }
    }
  }
}

function targetFile(name: string, args: Record<string, unknown>, cwd: string) {
  return (name === 'read_file' || name === 'office_file' && args.action === 'inspect') &&
    typeof args.path === 'string' && args.path.trim() ? path.resolve(cwd, args.path.trim()) : undefined;
}

const validFor = 10 * 60_000;
const recent = (at: number) => Date.now() - at <= validFor;

export class ActionObservations {
  private browserEvidence?: {
    document: string; url: string; subjects: Set<string>; fields: ReadonlyMap<string, string | undefined>; focus?: string; at: number;
  };
  private desktopEvidence?: { front?: ObservedDesktopContext; background?: DesktopActionState['background']; at: number };
  private readonly officeCopies = new Map<string, (target: string) => void>();
  private readonly presentationCreates = new Map<string, (target: string) => void>();
  private readonly requestedCreates = new Map<string, (target: string) => void>();
  private readonly files = new Map<string, { identity: string; at: number }>();

  constructor(
    private readonly browser: SemanticBrowserEngine,
    private readonly driver: OSDriver,
    private readonly desktop: DesktopActionState,
    private readonly visual: VisualActionState,
    private readonly resuming: boolean,
    private readonly surfaces: ReadonlySet<ObservationSurface>,
    private readonly adaptiveSurfaces: ReadonlySet<ObservationSurface> = new Set(),
    private readonly scopedSurfaces: ReadonlySet<ObservationSurface> = new Set(),
    private readonly scopedOrigin?: string,
    private readonly scopedActions: ReadonlySet<HarnessEvidence['action']> = new Set()
  ) {}

  private active(surface: ObservationSurface) {
    return this.resuming || this.surfaces.has(surface) || this.adaptiveSurfaces.has(surface) || this.scopedSurfaces.has(surface);
  }

  private requires(surface: ObservationSurface, name: string, args: Record<string, unknown>) {
    if (this.resuming || this.surfaces.has(surface)) return true;
    if (this.scopedSurfaces.has(surface) && this.scopedActions.has(classifyHarnessTool({ name, args }).action) &&
        (surface !== 'browser' || this.scopedOrigin && this.scopedOrigin === browserOrigin(this.browser.getActiveTaskUrl()))) return true;
    if (!this.adaptiveSurfaces.has(surface)) return false;
    if (surface === 'browser') {
      return args.action === 'fill_fields' || args.action === 'select_ref' || args.action === 'fill_ref' && args.pressEnter !== true;
    }
    if (surface === 'desktop') return name === 'desktop_app_control' && args.action === 'set_element_value';
    return name === 'write_file' || name === 'edit_file' || name === 'export_office_document' || name === 'table_aggregate' ||
      name === 'office_file' && ['patch', 'recalculate', 'audit'].includes(String(args.action));
  }

  // Only the task planner can bind a fresh destination. Keep each tool's
  // observation separate and re-check the parent identity before publication.
  observeNewOutputs(workspace: string, outputs: readonly FileOutputCheck[],
    tool: 'write_file' | 'office_file' | 'export_office_document' = 'write_file', auditCopy = false) {
    const args = tool === 'office_file' ? { action: auditCopy ? 'audit' : 'patch' } : tool === 'export_office_document' ? { format: 'pptx' } : {};
    if ((this.resuming && !(tool === 'office_file' && auditCopy)) || !this.requires('file', tool, args)) return;
    const guards = tool === 'office_file' ? this.officeCopies :
      tool === 'export_office_document' ? this.presentationCreates : this.requestedCreates;
    for (const { path: file, baseline } of outputs) {
      if (baseline !== null) continue;
      const parent = path.dirname(file);
      try {
        const root = realpathSync.native(workspace);
        const directory = realpathSync.native(parent);
        const relative = path.relative(root, directory);
        if (path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) continue;
        const initial = statSync(parent, { bigint: true });
        if (!initial.isDirectory() || lstatSync(file, { throwIfNoEntry: false })) continue;
        const at = Date.now();
        guards.set(file, (target) => {
          try {
            const current = statSync(parent, { bigint: true });
            if (path.resolve(target) === file && recent(at) && realpathSync.native(parent) === directory &&
                current.dev === initial.dev && current.ino === initial.ino &&
                !lstatSync(file, { throwIfNoEntry: false })) return;
          } catch {
            // Missing or inaccessible directories invalidate the original observation.
          }
          throw new ObservationRequired('file', '文件或所在目录已变化，请重新核对目标：' + path.basename(file));
        });
      } catch {
        // Unknown paths and missing parent directories still require an explicit read.
      }
    }
  }

  creationGuard(name: string, file?: string) {
    if (!file) return;
    if (name === 'office_file') return this.officeCopies.get(file);
    if (name === 'export_office_document') return this.presentationCreates.get(file);
    if (name !== 'write_file') return;
    const observed = this.files.get(file);
    if (!observed || observed.identity.startsWith('absent:')) return this.requestedCreates.get(file);
  }

  private browserFields() {
    const fields = new Map<string, string | undefined>();
    for (const { label, ref } of this.browser.listNamedFields()) {
      fields.set(label, fields.has(label) ? undefined : this.browser.getActionSubject(ref));
    }
    return fields;
  }

  async beforeRead(name: string, args: Record<string, unknown>, cwd: string) {
    if (!this.active('file')) return;
    const file = targetFile(name, args, cwd);
    if (file) return fileIdentity(file);
  }

  async record(name: string, args: Record<string, unknown>, result: ToolExecutionOutput, cwd: string, before?: string) {
    if (name === 'browser_control' && this.active('browser') && result.outcome !== 'blocked' &&
        ['snapshot', 'navigate', 'wait_for', 'wait_for_text'].includes(String(args.action))) {
      const evidence = result.browserObservation;
      if (evidence && evidence.documentId === await this.browser.readActionDocumentId()) {
        const focus = (await this.browser.describeActionTarget(''))?.target;
        if (evidence.documentId === await this.browser.readActionDocumentId() && evidence.url === this.browser.getActiveTaskUrl()) {
          this.browserEvidence = {
            document: evidence.documentId, url: evidence.url, subjects: new Set(evidence.subjects),
            fields: this.browserFields(), focus, at: Date.now()
          };
          return 'browser' as const;
        }
      }
    }
    if (name === 'desktop_app_control' && this.active('desktop') && result.outcome !== 'blocked' &&
        ['inspect_tree', 'open_or_focus_app'].includes(String(args.action))) {
      this.desktopEvidence = { front: this.desktop.front, background: this.desktop.background, at: Date.now() };
      return 'desktop' as const;
    }
    const file = before && targetFile(name, args, cwd);
    if (file && before && (result.outcome !== 'blocked' || before.startsWith('absent:')) && await fileIdentity(file) === before) {
      this.files.set(file, { identity: before, at: Date.now() });
      return 'file' as const;
    }
  }

  async verify(name: string, args: Record<string, unknown>, cwd: string): Promise<ReadonlyMap<string, string> | undefined> {
    if (name === 'browser_control') {
      if (!this.requires('browser', name, args)) return;
      const evidence = this.browserEvidence;
      const document = await this.browser.readActionDocumentId();
      const refs = [args.ref, args.accountRef, args.recipientRef].filter((value): value is string => typeof value === 'string' && Boolean(value));
      const anchored = evidence && refs.every((ref) => evidence.subjects.has(this.browser.getActionSubject(ref) ?? ''));
      if (!evidence || !recent(evidence.at) || document !== evidence.document || this.browser.getActiveTaskUrl() !== evidence.url || !anchored) {
        throw new ObservationRequired('browser', '请先观察本次要操作的网页与控件，使用同一标签页的最新快照。');
      }
      if (args.action === 'fill_fields' && Array.isArray(args.fields) && args.fields.length >= 2 && args.fields.length <= 12) {
        const labels = args.fields.map((field: { label?: unknown } | undefined) =>
          typeof field?.label === 'string' ? field.label.trim() : '');
        if (labels.every(Boolean) && new Set(labels).size === labels.length) {
          const current = await this.browser.bindBatchFields(evidence.url, labels);
          const subjects = new Map<string, string>();
          for (const label of labels) {
            const subject = evidence.fields.get(label);
            if (subject && evidence.subjects.has(subject) && subject === current?.fields.get(label)) subjects.set(label, subject);
          }
          if (subjects.size !== labels.length || args.url !== evidence.url || current?.document !== document) {
            throw new ObservationRequired('browser', '请先观察本次要操作的网页与控件，批量字段与已观察目标不一致。');
          }
          return subjects;
        }
      }
      if (args.action === 'press_key' || args.accountRef || args.recipientRef) {
        const target = await this.browser.describeActionTarget(
          typeof args.ref === 'string' ? args.ref : '',
          typeof args.accountRef === 'string' ? args.accountRef : undefined,
          typeof args.recipientRef === 'string' ? args.recipientRef : undefined,
          args.action === 'press_key'
        );
        if (document !== await this.browser.readActionDocumentId() || !target ||
            (args.action === 'press_key' && (!evidence.focus || target.target !== evidence.focus)) ||
            (args.accountRef && !target.account) || (args.recipientRef && !target.recipient)) {
          throw new ObservationRequired('browser', '当前网页焦点、账号或接收对象已变化，请重新观察。');
        }
      }
      return;
    }
    if (name === 'desktop_app_control' || name === 'visual_screen_fallback') {
      if (!this.requires('desktop', name, args)) return;
      const evidence = this.desktopEvidence;
      const app = String(args.app || 'auto').toLowerCase();
      if (name === 'desktop_app_control' && args.action === 'press_element' && evidence?.background?.app.toLowerCase() === app &&
          recent(evidence.at)) {
        const current = await this.driver.inspectBackgroundApp(evidence.background.app);
        if (current?.windowId === evidence.background.windowId) return;
      }
      const observed = name === 'visual_screen_fallback' ? this.visual.observation : undefined;
      const snapshot = observed?.front ?? evidence?.front;
      const current = await this.driver.observeDesktopContext();
      const selector = typeof args.selector === 'string' ? args.selector.trim() : '';
      const ref = desktopControlRef(selector);
      const matches = this.desktop.nodes?.some((node) => ref
        ? node.ref === ref : node.label.trim().normalize('NFKC').toLowerCase() === selector.normalize('NFKC').toLowerCase()) ||
        Boolean(ref && this.desktop.ocr?.nodes.some((node) => node.ref === ref));
      if (snapshot && sameDesktopWindow(snapshot, current) && (app === 'auto' || current.appName?.toLowerCase() === app) &&
          (observed ? args.observationId === observed.id : evidence && recent(evidence.at) && matches)) return;
      throw new ObservationRequired('desktop', '请先观察本次要操作的应用窗口与控件，再使用该窗口最新的编号。');
    }
    if (['write_file', 'edit_file', 'office_file', 'export_office_document', 'table_aggregate'].includes(name)) {
      if (!this.requires('file', name, args)) return;
      const files = fileTargets(name, args, cwd);
      for (const file of files) {
        const guard = name !== 'office_file' || (args.action === 'patch' || args.action === 'audit') &&
          typeof args.outputPath === 'string' && path.resolve(cwd, args.outputPath) === file &&
          typeof args.path === 'string' && path.resolve(cwd, args.path) !== file
          ? this.creationGuard(name, file) : undefined;
        if (guard) {
          guard(file);
          continue;
        }
        const evidence = this.files.get(file);
        if (evidence && recent(evidence.at) && await fileIdentity(file) === evidence.identity) continue;
        throw new ObservationRequired('file', `请先观察并读取本次要处理的文件：${path.basename(file)}。`);
      }
      if (files.length) return;
    }
    if (this.resuming) throw new Error('此恢复操作缺少可重新核对的具体目标，请确认已有结果后发起新任务。');
  }
}
