import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ToolCallEntry } from '../../shared/types';
import { sourceFileName } from '../store/fileVersionGuard';
import { runLifecycleHooks } from './lifecycleHooks';
import type { LocalFileContext } from './localFileTurn';
import type { NamedSources } from './namedSources';
import type { TurnSources } from './sourceReferences';

interface Entry {
  line: number;
  value: string;
}

function literalField(lines: string[], field: string): Entry | undefined {
  let found: Entry | undefined;
  for (const [index, raw] of lines.entries()) {
    const text = raw.trim().replace(/^[-*]\s+/u, '');
    if (!text.startsWith(field)) continue;
    const tail = text.slice(field.length);
    const match = /^(?:\s*[:：=]\s*|\s+)(.*)$/u.exec(tail);
    if (!match) continue;
    const value = match[1].trim();
    // A second match, even an identical one, may belong to another record.
    if (found || !value || value.length > 256 || /[\p{Cc}\p{Cf}\x60]/u.test(value)) return;
    found = { line: index + 1, value };
  }
  return found;
}

export async function runFieldComparison(request: NamedSources, sources: TurnSources, ctx: LocalFileContext) {
  const { session, assistantMsg: reply, signal } = ctx;
  const { workspaceDir } = session;
  const cwd = session.currentCwd || workspaceDir;
  const fields = request.fields;
  if (!fields?.length) throw Error('未指定要核对的字段。');
  const records: { file: string; name: string; entries: Entry[] }[] = [];
  reply.routeBadge = '本地 · 字段核对';
  const code = (value: string) => '\x60' + value + '\x60';
  try {
    for (const target of request.names) {
      signal.throwIfAborted();
      const file = path.resolve(cwd, target);
      const name = sourceFileName(workspaceDir, file);
      if (!name || name.includes('\x60')) throw Error('仅能核对当前工作区中的普通文本文件。');
      const start = Date.now();
      const call: ToolCallEntry = {
        id: randomUUID(),
        name: 'read_file',
        args: { path: target },
        status: 'running'
      };
      (reply.toolCalls ??= []).push(call);
      ctx.onPresenceChange({ phase: 'planning', statusText: '正在核对 ' + target, sessionId: session.id });
      ctx.publishReply();
      try {
        const hook = { sessionId: session.id, cwd, workspaceDir, toolName: call.name, args: call.args };
        const pre = await runLifecycleHooks({ ...hook, event: 'PreToolUse' });
        if (
          pre.blocked ||
          (pre.updatedArgs && (pre.updatedArgs.path !== target || Object.keys(pre.updatedArgs).length !== 1))
        ) {
          throw Error('读取被拦截或目标发生变化，已停止核对。');
        }
        const refusal = await ctx.authorize(call, (pending) => {
          call.status = pending ? 'awaiting_approval' : 'running';
          ctx.publishReply();
        });
        if (refusal) throw Error(refusal);
        signal.throwIfAborted();
        const text = sources.read(file);
        if (text === undefined)
          throw Error('无法核对 ' + code(name) + '，请确认文件存在且为工作区内的 UTF-8 文本。');
        ctx.markTool(false);
        const lines = text.split('\n');
        const entries = fields.map((field) => {
          const entry = literalField(lines, field);
          if (!entry)
            throw Error(code(name) + ' 中未找到唯一的 ' + code(field) + ' 值，请指定字段名或记录所在行。');
          return entry;
        });
        call.result = '已核对第 ' + entries.map((entry) => entry.line).join('、') + ' 行。';
        await runLifecycleHooks({ ...hook, event: 'PostToolUse', toolResult: call.result, toolError: false });
        call.status = 'done';
        records.push({ file, name, entries });
      } catch (error) {
        call.status = 'error';
        call.result = error instanceof Error ? error.message : '未完成文件核对。';
        throw error;
      } finally {
        call.durationMs = Date.now() - start;
      }
    }
    signal.throwIfAborted();
    if (records.some(({ file }) => !sources.current(file)))
      throw Error('核对时文件发生变化，请重新读取后再比较。');
    reply.content = fields
      .map((field, index) => {
        const values = new Set(records.map(({ entries }) => entries[index].value));
        const title =
          code(field) + (request.compare ? (values.size === 1 ? ' 的文本值相同' : ' 的文本值不同') : '');
        return [
          title,
          ...records.map(({ name, entries }) => {
            const { line, value } = entries[index];
            return '- ' + code(name + ':' + line) + '  ' + code(value);
          })
        ].join('\n');
      })
      .join('\n\n');
    reply.runStatus = 'answered';
  } catch (error) {
    reply.content = signal.aborted
      ? '已停止核对文件。'
      : error instanceof Error
        ? error.message
        : '暂时无法核对所有文件。';
    reply.runStatus = signal.aborted ? 'stopped' : 'needs_verification';
  }
  reply.firstTokenMs = Date.now() - ctx.startedAt;
  ctx.onPresenceChange({
    phase: reply.runStatus === 'needs_verification' ? 'needs_verification' : 'idle',
    statusText: '',
    sessionId: session.id
  });
  ctx.publishReply();
}
