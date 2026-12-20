import { randomUUID } from 'node:crypto';
import type { ToolCallEntry } from '../../shared/types';
import { pageObservation } from '../drivers/tabHandoff';
import type { TabCommand, TabResult } from './tabFieldReview';
import { continuation, reviewPage } from './tabLookupEvidence';
import type { PageLookup, PageRequest } from './tabLookupIntent';
import { TablePages } from './tabPagination';

export { parseTabLookup, TabPageConversation } from './tabLookupIntent';

export interface TabReadOptions {
  spreadsheet: true;
  pagination?: true;
  beforeConfirmation?: (pageCount?: number) => Promise<void>;
  beforeAdvance?: () => void;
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
  const pages = options?.pagination ? new TablePages() : undefined;
  const fail = (reason: string, login = false) => ({
    reason,
    content: reason,
    login,
    checks: pages?.checks ?? [],
    matrix: undefined
  });
  if ('clarification' in lookup) return fail(lookup.clarification);
  const { followId } = lookup;
  if (pages && (followId || lookup.scope.kind !== 'list')) return fail('请重新指定要跨页导出的表格和列名。');
  const expired = '无法确认与上次查询属于同一页面和账号。请重新指定记录和字段。';
  let first: ReturnType<typeof pageObservation>;
  const changed = '无法复核网页内容。请确认原标签页、账号和页面内容未改变，然后继续。';
  let index = 1;
  let total: number | undefined;
  let advanceId: string | undefined;
  const used = new Set<string>();
  // Every page requires a fresh pair. Only the second read can grant the
  // next step, and no handle is included in a logged tool call.
  while (true) {
    signal.throwIfAborted();
    const checking = Boolean(first);
    const command: TabCommand = advanceId
      ? { action: 'next_page', advanceId }
      : {
          action: 'snapshot',
          readOnly: true,
          ...(pages && { pagination: true }),
          ...(first ? { readId: first.readId } : followId ? { followId } : {})
        };
    if (advanceId) options?.beforeAdvance?.();
    const call: ToolCallEntry = {
      id: randomUUID(),
      name: 'browser_control',
      args: {
        action: command.action,
        ...(command.readOnly && { readOnly: true }),
        ...(pages && { pageNumber: index, pageCount: total, checking })
      },
      status: 'running'
    };
    start(call, checking);
    const began = Date.now();
    const reject = (reason: string, login = false) => {
      call.status = 'error';
      delete call.verification;
      call.result = pages && !login ? '第 ' + index + ' 页未通过核验。' + reason : reason;
      return fail(call.result, login);
    };
    let result;
    try {
      result = await run(command);
    } catch {
      signal.throwIfAborted();
      return reject(followId ? expired : '原标签页连接中断。请回到原标签页确认授权后继续。');
    } finally {
      call.durationMs = Date.now() - began;
    }
    signal.throwIfAborted();
    const current = pageObservation(result, first?.readId, Boolean(pages));
    if (!current) {
      if (followId) return reject(expired);
      if (result.login) {
        if (options?.spreadsheet && (checking || index > 1))
          return reject('登录状态已变化。请确认账号后重新发起导出。');
        return reject('请在授权的原标签页完成登录或验证，然后从检查点继续。', true);
      }
      if (result.upgradeRequired || (pages && !result.blocked && !result.page))
        return reject('请更新并重新加载 PetPilot 标签页接管扩展 1.6.0，再授权当前页。');
      if (pages)
        return reject(
          '请使用接管扩展 1.6.0 或更高版本，从第一页开始。确认账号未变、只有一张完整表格、分页按钮可见且总页数不超过 20 页。'
        );
      return reject(checking ? changed : '无法核实页面正文。请确认授权并缩小页面结果范围后继续。');
    }
    if (pages) {
      if (
        current.page?.index !== index ||
        (total !== undefined && current.page.total !== total) ||
        (!checking && used.has(current.readId)) ||
        (current.advanceId && used.has(current.advanceId))
      )
        return reject('页码、总页数或页面凭据不一致，请回到第一页重新导出。');
      total = current.page.total;
      used.add(current.readId);
      if (current.advanceId) used.add(current.advanceId);
      advanceId = undefined;
    }
    if (first) {
      if (
        current.text !== first.text ||
        JSON.stringify(current.readTables) !== JSON.stringify(first.readTables) ||
        (followId && (!current.followId || current.followId === followId))
      )
        return reject(followId ? expired : changed);
      call.status = 'done';
      call.result = '两次读取的可见正文一致。';
      call.verification = 'readback';
      const answer = reviewPage(lookup, current.readLines, current.readTables, origin, options?.spreadsheet);
      if (pages) {
        const source = current.readTables?.[0];
        if (!source || !total || answer.reason) return reject(answer.reason || changed);
        const issue = pages.append(index, source, current.readLines, answer);
        if (issue) return reject(issue);
        call.result = '已核对第 ' + index + '/' + total + ' 页，共 ' + source.count + ' 行。';
        if (index === total) return pages.result(total);
        if (!current.advanceId) return reject('没有可核实的下一页。');
        advanceId = current.advanceId;
        first = undefined;
        index++;
        continue;
      }
      if (current.followId && !answer.reason && answer.checks.some((row) => row.pageSource)) {
        remember?.(continuation(lookup, answer.checks), current.followId);
      }
      return answer;
    }
    if (current.followId !== followId) return reject(followId ? expired : changed);
    call.status = 'done';
    call.result = pages ? '已读取第 ' + index + '/' + total + ' 页。' : '已读取授权标签页的可见正文。';
    first = current;
    // A change during approval must invalidate the confirmation read.
    if (index === 1 && options?.beforeConfirmation) {
      const preview = reviewPage(lookup, first.readLines, first.readTables, origin, true);
      if (pages && preview.reason) return reject(preview.reason);
      if (pages || preview.matrix) await options.beforeConfirmation(total);
    }
  }
}
