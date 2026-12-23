import { randomUUID } from 'node:crypto';
import type { ToolCallEntry } from '../../shared/types';
import { pageObservation } from '../drivers/tabHandoff';
import type { TabCommand, TabResult } from './tabFieldReview';
import { continuation, reviewPage } from './tabLookupEvidence';
import { normalize, type PageLookup, type PageRequest } from './tabLookupIntent';
import { TablePages } from './tabPagination';

export { parseTabLookup, TabPageConversation } from './tabLookupIntent';

export interface TabReadOptions {
  spreadsheet: true;
  readSignal?: AbortSignal;
  onFollowUp?: (remember: () => void) => void;
  pagination?: true;
  scrollRows?: true;
  beforeConfirmation?: (pageCount?: number, rowCount?: number, headers?: string[]) => Promise<void>;
  // A correction must not discard the original read handle or cause a second traversal.
  beforeNextRead?: () => Promise<void> | undefined;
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
  const mode = options?.scrollRows ? 'scroll' : options?.pagination ? 'page' : undefined;
  const pages = mode && !('clarification' in lookup) ? new TablePages(lookup, origin) : undefined;
  const fail = (reason: string, login = false) => ({
    reason,
    content: reason,
    login,
    checks: pages?.checks ?? [],
    matrix: undefined
  });
  if ('clarification' in lookup) return fail(lookup.clarification);
  const { followId } = lookup;
  if (pages && (followId || lookup.scope.kind !== 'list' || (options?.pagination && options.scrollRows)))
    return fail('请单独指定要翻页或滚动导出的表格和列名。');
  const expired = '无法确认与上次查询属于同一页面和账号。请重新指定记录和字段。';
  let first: ReturnType<typeof pageObservation>;
  const changed = '无法复核网页内容。请确认原标签页、账号和页面内容未改变，然后继续。';
  let index = 1;
  let total: number | undefined;
  let lastRow = 0;
  let advanceId: string | undefined;
  const used = new Set<string>();
  // Every page requires a fresh pair. Only the second read can grant the
  // next step, and no handle is included in a logged tool call.
  while (true) {
    signal.throwIfAborted();
    if (first || index > 1) {
      const pending = options?.beforeNextRead?.();
      if (pending) await pending;
      signal.throwIfAborted();
    }
    const checking = Boolean(first);
    const command: TabCommand = advanceId
      ? { action: mode === 'scroll' ? 'scroll_rows' : 'next_page', advanceId }
      : {
          action: 'snapshot',
          readOnly: true,
          ...(mode === 'page' && { pagination: true }),
          ...(mode === 'scroll' && { scrollRows: true }),
          ...(first ? { readId: first.readId } : followId ? { followId } : {})
        };
    if (advanceId) options?.beforeAdvance?.();
    const call: ToolCallEntry = {
      id: randomUUID(),
      name: 'browser_control',
      args: {
        action: command.action,
        ...(command.readOnly && { readOnly: true }),
        ...(mode === 'page' && { pageNumber: index, pageCount: total, checking }),
        ...(mode === 'scroll' && { lastRow, rowCount: total, checking })
      },
      status: 'running'
    };
    start(call, checking);
    const began = Date.now();
    const reject = (reason: string, login = false) => {
      call.status = 'error';
      delete call.verification;
      call.result = mode === 'page' && !login ? '第 ' + index + ' 页未通过核验。' + reason : reason;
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
    const current = pageObservation(result, first?.readId, mode);
    if (!current) {
      if (followId) return reject(expired);
      if (result.login) {
        if (options?.spreadsheet && (checking || index > 1))
          return reject('登录状态已变化。请确认账号后重新发起导出。');
        return reject('请在授权的原标签页完成登录或验证，然后从检查点继续。', true);
      }
      if (pages && result.tableIssue) return reject(result.tableIssue);
      if (result.upgradeRequired || (pages && !result.blocked && !result.page && !result.range))
        return reject('请更新并重新加载 PetPilot 标签页接管扩展 1.7.0，再授权当前页。');
      if (mode === 'scroll')
        return reject(
          '无法核实滚动表格。请使用接管扩展 1.7.0，从列表顶部开始，确认行号连续、总行数可读且账号未变。'
        );
      if (pages)
        return reject(
          '请使用接管扩展 1.7.0 或更高版本，从第一页开始。确认账号未变、只有一张完整表格、分页按钮可见且总页数不超过 20 页。'
        );
      return reject(checking ? changed : '无法核实页面正文。请确认授权并缩小页面结果范围后继续。');
    }
    if (pages) {
      const count = current.range?.total ?? current.page?.total;
      if (
        !count ||
        (mode === 'page' && current.page?.index !== index) ||
        (mode === 'scroll' && (!current.range || (index === 1 && current.range.start !== 1))) ||
        (total !== undefined && count !== total) ||
        (!checking && used.has(current.readId)) ||
        (current.advanceId && used.has(current.advanceId))
      )
        return reject('读取范围、总数或页面凭据不一致，请回到列表开头重新导出。');
      total = count;
      used.add(current.readId);
      if (current.advanceId) used.add(current.advanceId);
      advanceId = undefined;
    }
    if (first) {
      if (
        current.text !== first.text ||
        JSON.stringify(current.range) !== JSON.stringify(first.range) ||
        JSON.stringify(current.readTables) !== JSON.stringify(first.readTables) ||
        JSON.stringify(current.readSources) !== JSON.stringify(first.readSources) ||
        (followId && (!current.followId || current.followId === followId))
      )
        return reject(followId ? expired : changed);
      call.status = 'done';
      call.result = '两次读取的可见正文一致。';
      call.verification = 'readback';
      if (pages) {
        const source = current.readTables?.[0];
        if (!source || !total) return reject(changed);
        const issue = pages.append(index, source, current.readLines, current.range);
        if (issue) return reject(issue);
        lastRow = current.range?.end ?? 0;
        call.result = current.range
          ? '已连续核对 ' + lastRow + '/' + total + ' 行。'
          : '已核对第 ' + index + '/' + total + ' 页，共 ' + source.count + ' 行。';
        if ((current.range ? lastRow : index) === total) return pages.result(current.page?.total);
        if (!current.advanceId) return reject('无法核实后续记录。');
        if (index >= 60) return reject('已达到 60 次分段读取上限。请缩小表格范围后重试。');
        advanceId = current.advanceId;
        first = undefined;
        index++;
        continue;
      }
      const answer = reviewPage(
        lookup,
        current.readLines,
        current.readTables,
        origin,
        options?.spreadsheet,
        0,
        current.readSources
      );
      if (current.followId && !answer.reason && answer.checks.some((row) => row.pageSource)) {
        const next = continuation(
          lookup,
          answer.checks,
          current.readLines,
          current.readTables,
          current.readSources
        );
        if (next) remember?.(next, current.followId);
      }
      return answer;
    }
    if (current.followId !== followId) return reject(followId ? expired : changed);
    call.status = 'done';
    call.result = current.range
      ? '已读取第 ' + current.range.start + ' 至 ' + current.range.end + ' 行。'
      : pages
        ? '已读取第 ' + index + '/' + total + ' 页。'
        : '已读取授权标签页的可见正文。';
    first = current;
    // A change during approval must invalidate the confirmation read.
    if (index === 1 && options?.beforeConfirmation) {
      const preview = reviewPage(
        lookup,
        first.readLines,
        first.readTables,
        origin,
        true,
        0,
        first.readSources
      );
      if (pages && preview.reason) return reject(preview.reason);
      if (pages || preview.matrix)
        await options.beforeConfirmation(
          current.page?.total,
          current.range?.total,
          preview.matrix?.[0] ??
            current.readTables?.[0]?.headers.filter(
              (name) =>
                !lookup.labels.length || lookup.labels.some((label) => normalize(label) === normalize(name))
            )
        );
    }
  }
}
