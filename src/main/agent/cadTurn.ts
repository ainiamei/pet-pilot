import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { AgentSession, ChatMessage, PetPresenceState, ToolCallEntry } from '../../shared/types';
import type { Drawing } from '../../shared/cad';
import type { AppStore } from '../store/appStore';
import { getSharedUndoLedger } from '../store/undoLedger';
import { cadDrawing } from '../cad/dwg';
import { selectedCircle, type CadIntent } from '../cad/cadIntent';
import { assertTaskPath } from './taskPath';

interface Context {
  session: AgentSession;
  assistantMsg: ChatMessage;
  store: AppStore;
  startedAt: number;
  signal: AbortSignal;
  authorize: (call: ToolCallEntry, waiting: (pending: boolean) => void) => Promise<string | undefined>;
  publishReply: () => void;
  onPresenceChange: (state: PetPresenceState) => void;
  markTool: (mutating: boolean) => void;
  registerUndo: (transaction: { id: string; label: string }) => void;
}

function destination(session: AgentSession, filename: string | undefined, title: string) {
  const cwd = session.currentCwd || session.workspaceDir;
  assertTaskPath(session.workspaceDir, cwd);
  const folder = realpathSync(cwd);
  const identity = statSync(folder, { bigint: true });
  const verify = (file: string) => {
    const current = statSync(cwd, { bigint: true });
    if (
      realpathSync(cwd) !== folder ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      path.dirname(file) !== folder
    )
      throw Error('当前目录已变更，请重新确认。');
    assertTaskPath(session.workspaceDir, file);
    if (lstatSync(file, { throwIfNoEntry: false })) throw Error('同名 DWG 已存在，请指定新文件名。');
  };
  for (let i = 1; i <= 100; i++) {
    const file = path.join(folder, filename ?? title + (i === 1 ? '' : ' (' + i + ')') + '.dwg');
    if (!filename && lstatSync(file, { throwIfNoEntry: false })) continue;
    verify(file);
    return { file, verify };
  }
  throw Error('同名图纸过多，请指定新文件名。');
}

function summary(drawing: Drawing) {
  const counts = Object.entries(drawing.counts)
    .map(([kind, n]) => kind + ' × ' + n)
    .join('，');
  const diameters = new Map<number, number>();
  for (const e of drawing.entities)
    if (e.kind === 'circle') diameters.set(e.diameter, (diameters.get(e.diameter) ?? 0) + 1);
  const circles = Array.from(diameters, ([d, n]) => 'Ø' + Number(d.toFixed(6)) + ' × ' + n).slice(0, 10);
  return [
    drawing.units + ' · ' + drawing.version + ' · ' + counts.slice(0, 400),
    circles.length
      ? '圆的直径与数量为 ' + circles.join('，') + (diameters.size > 10 ? ' 等' : '') + '。'
      : '',
    drawing.readOnlyReason
  ]
    .filter(Boolean)
    .join('\n\n');
}

function snapshot(drawing: Drawing, changed?: string[]) {
  const { path, revision, units, entities } = drawing;
  // Keep session files bounded even for a large external drawing.
  const preview =
    entities.length && entities.length <= 500 && JSON.stringify(entities).length <= 100000
      ? entities
      : undefined;
  return { path, revision, units, entities: preview, changed, readOnly: Boolean(drawing.readOnlyReason) };
}

export async function runCadTurn(request: CadIntent, ctx: Context) {
  const { session, assistantMsg: reply, signal } = ctx;
  const notify = (phase: PetPresenceState['phase'], statusText: string) =>
    ctx.onPresenceChange({ phase, statusText, sessionId: session.id });
  reply.routeBadge = '本地 DWG';
  reply.firstTokenMs = Date.now() - ctx.startedAt;
  if ('clarify' in request) {
    reply.content = request.clarify;
    reply.runStatus = 'answered';
    notify('idle', '');
    return;
  }
  const call: ToolCallEntry = {
    id: randomUUID(),
    name: 'cad_drawing',
    args: { action: request.action },
    status: 'running'
  };
  (reply.toolCalls ??= []).push(call);
  const cwd = session.currentCwd || session.workspaceDir;
  let inspected: Drawing | undefined;
  try {
    signal.throwIfAborted();
    let detail = '';
    let edit: { id: string; diameter: number } | undefined;
    if (request.action !== 'create') {
      const file = path.resolve(cwd, request.source.path);
      call.args.path = file;
      notify('planning', '正在读取 DWG 的图层、尺寸和图元…');
      ctx.publishReply();
      ctx.markTool(false);
      const drawing = await cadDrawing({ action: 'inspect', path: file }, cwd, signal);
      if (request.source.revision && drawing.revision !== request.source.revision)
        throw Error('原图已变化，请重新附上图纸并确认目标。');
      inspected = drawing;
      if (request.action === 'patch') {
        if (drawing.readOnlyReason) throw Error(drawing.readOnlyReason);
        const target = selectedCircle(drawing, request);
        edit = { id: target.id, diameter: request.diameter };
        detail =
          '图元 #' +
          target.id +
          '，圆心 (' +
          target.center.map((n) => Number(n.toFixed(6))).join(', ') +
          ')，直径从 ' +
          target.diameter +
          ' 改为 ' +
          edit.diameter +
          ' mm。';
      }
    }
    if (request.action === 'inspect' && inspected) {
      reply.content = '已读取 ' + path.basename(inspected.path) + '。\n\n' + summary(inspected);
      reply.cadSnapshot = snapshot(inspected);
      reply.runStatus = 'completed';
      call.status = 'done';
      call.result = reply.content;
      notify('completed', '已读取图纸');
      return;
    }
    if (request.action === 'inspect') throw Error('未读取到图纸。');
    const title = request.action === 'create' ? request.title : '零件修订';
    const { file, verify } = destination(session, request.filename, title);
    call.args =
      request.action === 'create'
        ? { action: 'create', part: request.part, outputPath: file }
        : {
            action: 'patch',
            path: inspected?.path,
            revision: inspected?.revision,
            edits: [edit],
            outputPath: file,
            detail
          };
    const denied = await ctx.authorize(call, (waiting) => {
      call.status = waiting ? 'awaiting_approval' : 'running';
      if (waiting) reply.assistedExecution = true;
      ctx.publishReply();
    });
    signal.throwIfAborted();
    if (denied) throw Error(denied);
    verify(file);
    notify('planning', '正在生成 DWG 并逐项回读核对…');
    ctx.markTool(true);
    ctx.publishReply();
    const result = await cadDrawing(call.args, cwd, signal, verify);
    const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
    const transaction = ledger.recordCreatedFile(file, '创建图纸 ' + path.basename(file), {
      requireSeal: true,
      sessionId: session.id
    });
    ledger.sealTransaction(transaction.id);
    ctx.registerUndo(transaction);
    reply.cadSnapshot = snapshot(result, edit ? [edit.id] : undefined);
    reply.artifacts = [file];
    reply.requirements = [
      {
        label: '回读核对 DWG 版本、毫米单位、图层、图元和尺寸',
        passed: true,
        detail: result.entities.length + ' 个图元通过核对。'
      }
    ];
    const name = path.basename(file);
    reply.content = [
      edit ? detail + '已另存为 ' + name + '，原图保留。' : '已生成 ' + name + '。',
      summary(result),
      '已逐项核对图元和标注。加工前请复核设计与公差。'
    ].join('\n\n');
    call.status = 'done';
    call.verification = 'artifact';
    call.result = reply.content;
    reply.runStatus = 'completed';
    notify('completed', '已保存并核对 DWG');
  } catch (error) {
    call.status = 'error';
    signal.throwIfAborted();
    call.result = error instanceof Error ? error.message : '未能完成 DWG 操作。';
    reply.content = 'DWG 操作未完成。' + call.result;
    reply.runStatus = 'needs_verification';
    if (inspected) reply.cadSnapshot = snapshot(inspected);
    notify('needs_verification', call.result);
  }
}
