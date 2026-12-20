import { randomUUID } from 'node:crypto';
import type { ToolCallEntry } from '../../shared/types';
import { pageObservation } from '../drivers/tabHandoff';
import type { TabCommand, TabResult } from './tabFieldReview';
import { continuation, reviewPage } from './tabLookupEvidence';
import type { PageLookup, PageRequest } from './tabLookupIntent';

export { parseTabLookup, TabPageConversation } from './tabLookupIntent';

export interface TabReadOptions {
  spreadsheet: true;
  beforeConfirmation?: () => Promise<void>;
}

export async function readTabPage(
  lookup: PageRequest,
  origin: string,
  run: (command: TabCommand) => Promise<TabResult>,
  signal: AbortSignal,
  start: (call: ToolCallEntry, checking: boolean) => void,
  remember?: (query: PageLookup, followId: string) => void,
  options?: TabReadOptions
) {
  const fail = (reason: string, login = false) => ({
    reason,
    content: reason,
    login,
    checks: [],
    matrix: undefined
  });
  if ('clarification' in lookup) return fail(lookup.clarification);
  const { followId } = lookup;
  const expired = '无法确认与上次查询属于同一页面和账号。请重新指定记录和字段。';
  let first: ReturnType<typeof pageObservation>;
  const changed = '无法复核网页内容。请确认原标签页、账号和页面内容未改变，然后继续。';
  for (const checking of [false, true]) {
    signal.throwIfAborted();
    const action = 'snapshot';
    const call: ToolCallEntry = {
      id: randomUUID(),
      name: 'browser_control',
      args: { action, readOnly: true },
      status: 'running'
    };
    start(call, checking);
    const began = Date.now();
    let result;
    try {
      // The observation handle must never be included in a logged tool call.
      result = await run({
        action,
        readOnly: true,
        ...(first ? { readId: first.readId } : followId ? { followId } : {})
      });
    } catch {
      signal.throwIfAborted();
      call.status = 'error';
      call.result = followId ? expired : '原标签页连接中断。请回到原标签页确认授权后继续。';
      return fail(call.result);
    } finally {
      call.durationMs = Date.now() - began;
    }
    signal.throwIfAborted();
    const current = pageObservation(result, first?.readId);
    const invalid = first
      ? current?.text !== first.text ||
        JSON.stringify(current?.readTables) !== JSON.stringify(first.readTables) ||
        (followId && (!current?.followId || current.followId === followId))
      : current?.followId !== followId;
    if (!current || invalid) {
      call.status = 'error';
      call.result = followId
        ? expired
        : result.login
          ? '请在授权的原标签页完成登录或验证，然后从检查点继续。'
          : result.upgradeRequired
            ? '请更新并重新加载 PetPilot 标签页接管扩展 1.5.0，再授权当前页。'
            : checking
              ? changed
              : '无法核实页面正文。请确认授权并缩小页面结果范围后继续。';
      if (options?.spreadsheet && checking && result.login)
        call.result = '复核时登录状态已变化。请确认账号后重新发起导出。';
      return fail(call.result, !followId && result.login && !(options?.spreadsheet && checking));
    }
    call.status = 'done';
    if (first) {
      call.result = '两次读取的可见正文一致。';
      call.verification = 'readback';
      const answer = reviewPage(lookup, current.readLines, current.readTables, origin, options?.spreadsheet);
      if (current.followId && !answer.reason && answer.checks.some((row) => row.pageSource)) {
        remember?.(continuation(lookup, answer.checks), current.followId);
      }
      return answer;
    }
    call.result = '已读取授权标签页的可见正文。';
    first = current;
    // Keep approval inside the lifetime of the first observation. A different
    // tab, document, account or body must invalidate the second read.
    if (options?.beforeConfirmation) {
      const preview = reviewPage(lookup, first.readLines, first.readTables, origin, true);
      if (preview.matrix) await options.beforeConfirmation();
    }
  }
  return fail(changed);
}
