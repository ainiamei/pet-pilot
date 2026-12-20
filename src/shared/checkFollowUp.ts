import { checkGroupIntent, checkTarget } from './checkGroupIntent';
import { repairPlan } from './repairIntent';
import {
  commandResult,
  terminalQuoteProof,
  terminalQuoteVersion,
  terminalRecord,
  terminalText,
  type TerminalRange
} from './terminalQuote';
import { isTerminalDetail, MAX_DIAGNOSTIC_CHARS, COMPACT_DIAGNOSTIC_CHARS } from './terminalDetail';
import { MAX_QUOTE_CHARACTERS, MAX_SOURCE_QUOTES, type TerminalQuote } from './sourceQuote';
import type { AgentSession, ExecutionMode, ProjectCheck } from './types';

export { checkTarget };

type Action = 'repair' | 'rerun';
interface Evidence {
  range: TerminalRange;
  payload: string;
  command: string;
}

export interface CheckFollowUp {
  intent: Action | 'status' | 'explain';
  items: Evidence[];
  prior: Array<{ digest: string; payload: string }>;
}

function instruction(input: string) {
  if (input.length > 240 || /[\r\n]/u.test(input)) return '';
  return input
    .trim()
    .normalize('NFKC')
    .replace(/[。.!]+$/u, '');
}

/** Only a direct request to repeat a check. Never parse command lines from prose or output. */
export function quotedCheckIntent(input: string): Action | undefined {
  const text = instruction(input);
  if (!text) return;
  const zh = text.replace(/ /g, '').replace(/^(?:请)?(?:帮我)?(?:先)?/u, '');
  const fix =
    /^(?:修复|修正|修好|修一下|解决)(?:一下)?(?:刚才的?|上次的?|上一轮的?|前面的?|这(?:个|些|段|条|次)|该|上述|引用的)?(?:测试的?|构建的?|检查的?)?(?:报错|错误|问题|失败的测试|失败用例|失败|代码)?(?:之?后)?[,、]?(?:并且|然后|并)?/u.exec(
      zh
    );
  const verify = fix ? zh.slice(fix[0].length) : zh;
  if (
    /^(?:(?:再)?(?:用|按|使用)(?:原来?的?|相同的?)命令)?(?:再)?(?:重新验证|重新检查|复验|重跑|重新运行|重新执行|再跑|再验证|再测)(?:一下|一次|一遍)?(?:原来?的?|上次的?|上一轮的?|刚才的?|这(?:个|条|些|次)|该|引用的)?(?:失败的?)?(?:测试|检查|命令|用例|构建|类型检查|静态检查|单测|lint)?(?:一下|一次|一遍)?$/iu.test(
      verify
    ) ||
    (fix && /^(?:再)?(?:验证|跑|测试)(?:一下|一次|一遍)?$/u.test(verify))
  )
    return fix ? 'repair' : 'rerun';
  const en = text.replace(/^please\s+/iu, '');
  const repair =
    /^(?:fix|repair|resolve)(?: (?:this|these|it|the))?(?: (?:last|previous))?(?: (?:errors?|issues?|failures?|failing tests?))?,? (?:and then |and |then )/iu.exec(
      en
    );
  if (
    /^(?:rerun|re-run|retest|recheck|verify)(?: (?:it|this|that|these|the))?(?: (?:original|same|previous|last|quoted|failed))?(?: (?:tests?|checks?|command|build|lint|typecheck))?(?: again)?$/iu.test(
      repair ? en.slice(repair[0].length) : en
    )
  )
    return repair ? 'repair' : 'rerun';
}

/** A short imperative may name a single failed check in the immediately
 * preceding exchange. It never grants replay authority to arbitrary quotes. */
export function linkedCheckIntent(input: string): Action | undefined {
  // A multi-check task needs fresh evidence for every check. Drop an implicit
  // single-check reference as soon as the user expands the draft.
  if ((repairPlan(input)?.length ?? 0) > 1) return;
  const group = checkGroupIntent(input);
  if (group === 'rerun' || group === 'repair') return group;
  const repeat = quotedCheckIntent(input);
  if (repeat) return repeat;
  const text = instruction(input);
  const zh = text.replace(/ /g, '').replace(/^(?:请)?(?:帮我)?(?:直接)?/u, '');
  const action = /^(?:修好|修一下|修复|修正|解决)(?:一下)?(.*)$/u.exec(zh);
  const reversed = /^把(.+?)(?:修好|修一下|修复|修正|解决)(?:一下)?$/u.exec(zh);
  const target = action?.[1] ?? reversed?.[1];
  if (
    (target !== undefined &&
      (!target ||
        target === '它' ||
        /^(?:刚才的?|上次的?|上一轮的?|这(?:个|些|条|次)|该)?(?:测试|构建|检查|单测|类型检查|静态检查)?(?:报错|错误|问题|失败|失败的测试|失败用例)$/u.test(
          target
        ))) ||
    /^(?:please )?(?:fix|repair|resolve) (?:this|it|that|(?:the |this |these |that )?(?:failing tests?|failures?|errors?|issues?))$/iu.test(
      text
    )
  )
    return 'repair';
}

export function checkQuestion(input: string) {
  const group = checkGroupIntent(input);
  if (group === 'status' || group === 'exit' || group === 'explain') return group;
  const text = instruction(input).replace(/[?。.! ]+$/u, '');
  if (!text) return;
  const zh = text
    .replace(/ /g, '')
    .replace(
      /^(?:请问|请告诉我|帮我看一下|请帮我|请)?(?:刚才的?|之前的?|上一轮的?|上次的?|这(?:一)?(?:次|条|个|段))?/u,
      ''
    );
  const subject = zh.replace(
    /^(?:测试|单测|检查|类型检查|静态检查|构建|命令|lint)(?:执行|运行)?(?:的)?/iu,
    ''
  );
  if (
    /^(?:退出码|返回码)(?:是)?(?:多少|什么|几)?$/u.test(subject) ||
    /^what (?:is|was) (?:the |its )?(?:(?:last|previous) )?(?:command )?exit code$/iu.test(text)
  )
    return 'exit';
  if (
    /^(?:成功|通过|失败|结束|停止|取消)(?:了)?(?:吗|没有|没)$/u.test(subject) ||
    /^did (?:it|that|this|(?:the|that|this) (?:(?:previous|last) )?(?:command|tests?|build|checks?)) (?:succeed|fail|pass|finish)$/iu.test(
      text
    )
  )
    return 'status';
  if (
    /^(?:(?:哪里|哪儿)(?:出错|错|报错)(?:了)?|(?:为什么会?|为何|怎么会)(?:刚才的?|上次的?)?(?:测试|检查|命令|构建)?(?:失败|报错|没通过|出错)(?:了|的)?|(?:失败|报错|错误)(?:的)?(?:原因是?什么|是怎么回事|是什么意思|怎么修复|怎么解决|如何处理|怎么回事))$/u.test(
      subject
    ) ||
    /^(?:帮我)?(?:解释|分析)(?:一下)?(?:刚才的?|上次的?|这(?:个|段|次))?(?:测试|检查|命令|构建)?(?:失败的?原因|报错|错误)$/u.test(
      zh
    ) ||
    /^(?:why did (?:it|this|(?:the |this )?(?:(?:previous|last) )?(?:tests?|checks?|build|command)) fail|(?:please )?explain (?:the |this )?(?:last |previous )?(?:error|failure))$/iu.test(
      text
    )
  )
    return 'explain';
}

/** Keep one contiguous, inspectable excerpt. Preserve UTF-16 offsets, including non-BMP output. */
function diagnosticRange(text: string, limit: number) {
  if (!text.trim()) return { start: 0, end: 0 };
  if (text.length <= limit) return { start: 0, end: text.length };
  const match =
    /(?:error TS\d+|(?:Syntax|Type|Reference|Assertion)Error|^[\t ]{0,80}(?:not ok \d+\b|error[:\[]|FAIL\b|FAILED\b|panic:|Traceback)|\bERR_[A-Z_]+)/imu.exec(
      text
    );
  const anchor = match?.index ?? text.trimEnd().length;
  let start = Math.min(Math.max(0, anchor - 380), text.length - limit);
  const newline = text.indexOf('\n', start);
  if (newline >= 0 && newline < anchor && newline < start + 220) start = newline + 1;
  if (/[\uDC00-\uDFFF]/u.test(text.charAt(start))) start++;
  let end = Math.min(text.length, start + limit);
  if (/[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
  return { start, end };
}

const stale = { issue: '上一轮检查记录无法核对，请在执行记录中重新选择。' };
const ambiguous = { issue: '有多项可能的检查，请在执行记录中引用要追问的那一条。' };

const noResult = { issue: '上一轮没有匹配的检查结果，请明确要核对的命令。' };

function evidence(
  session: AgentSession,
  messageId: string,
  row: ProjectCheck,
  options: { limit: number; useDetail: boolean; diagnosis: boolean; compact?: boolean }
): Evidence | undefined {
  const { limit, useDetail, diagnosis, compact } = options;
  if (!row.logId || !row.kind || row.kind === 'custom' || !['passed', 'failed'].includes(row.status)) return;
  const target = { sessionId: session.id, messageId, logId: row.logId };
  const log = terminalRecord(session, target);
  if (
    !log ||
    !log.checkStamp ||
    log.exitCode !== row.exitCode ||
    log.aborted ||
    log.timedOut ||
    log.withdrawn ||
    log.escalated ||
    log.sandboxViolation ||
    log.stopConfirmed === false ||
    (commandResult(log).state === '完成') !== (row.status === 'passed')
  )
    return;
  const metadata = useDetail && isTerminalDetail(log.detail) ? log.detail : undefined;
  const detail = compact ? metadata?.compactDiagnostic : metadata?.diagnostic;
  if (compact && metadata?.diagnostic && !detail) return;
  const range: TerminalRange = detail
    ? { ...target, detail: true, start: detail.start, end: detail.end }
    : { ...target, ...diagnosticRange(terminalText(log.output), limit) };
  if (diagnosis) range.diagnosis = true;
  try {
    const payload = range.detail
      ? terminalQuoteVersion(session, range)
      : terminalQuoteProof(session, range).payload;
    return { range, payload, command: log.command };
  } catch {
    return;
  }
}

/** Keep full diagnostics while they fit. If a group exceeds the shared quote
 * budget, shorten summaries first, then use only *sealed* compact excerpts.
 * Never split an arbitrary range out of a private detailed transcript. */
function collectEvidence(
  session: AgentSession,
  messageId: string,
  rows: ProjectCheck[],
  intent: CheckFollowUp['intent'],
  diagnosis: boolean
) {
  const useDetail = diagnosis || (rows.length === 1 && (intent === 'explain' || intent === 'repair'));
  const limit = diagnosis
    ? MAX_DIAGNOSTIC_CHARS
    : Math.min(MAX_DIAGNOSTIC_CHARS, Math.floor(MAX_QUOTE_CHARACTERS / rows.length));
  const items: Evidence[] = [];
  for (const row of rows) {
    const item = evidence(session, messageId, row, { limit, useDetail, diagnosis });
    if (!item || items.some((other) => other.range.logId === item.range.logId)) return stale;
    if (!diagnosis && useDetail && !item.range.end)
      return { issue: '本次检查没有输出，请补充报错或指定要检查的文件。' };
    items.push(item);
  }
  const size = ({ range }: Evidence) => range.end - range.start;
  let total = items.reduce((length, item) => length + size(item), 0);
  if (total <= MAX_QUOTE_CHARACTERS) return items;
  const order = items
    .map((_, i) => i)
    .sort(
      (a, b) =>
        Number(!!items[a].range.detail) - Number(!!items[b].range.detail) || size(items[b]) - size(items[a])
    );
  for (const i of order) {
    if (size(items[i]) <= COMPACT_DIAGNOSTIC_CHARS) continue;
    const smaller = evidence(session, messageId, rows[i], {
      limit: COMPACT_DIAGNOSTIC_CHARS,
      useDetail: true,
      diagnosis: true,
      compact: true
    });
    if (!smaller) continue;
    total += size(smaller) - size(items[i]);
    items[i] = smaller;
    if (total <= MAX_QUOTE_CHARACTERS) return items;
  }
  return { issue: '这组检查的详情超过 8,000 个字符，请点名其中一项或两项分别追问。' };
}

export function sameCheckRange(a: TerminalRange, b: TerminalRange) {
  return (
    a.sessionId === b.sessionId &&
    a.messageId === b.messageId &&
    a.logId === b.logId &&
    a.diagnosis === b.diagnosis &&
    a.detail === b.detail &&
    a.start === b.start &&
    a.end === b.end
  );
}

function selection(rows: ProjectCheck[], prompt: string, intent: CheckFollowUp['intent']) {
  const { kinds, failed: failedOnly } = checkTarget(prompt);
  const explicitGroup = checkGroupIntent(prompt);
  if (kinds.length > 1 && !explicitGroup)
    return { issue: '这条请求涉及多种检查，请分别指定要修复和复验的检查。' };
  if (kinds.some((kind) => !rows.some((row) => row.kind === kind))) return noResult;
  const candidates = rows.filter((row) => !kinds.length || kinds.some((kind) => kind === row.kind));
  const failed = candidates.filter((row) => row.status === 'failed');
  const needFailure =
    intent === 'repair' || intent === 'explain' || (intent === 'rerun' && failedOnly && !explicitGroup);
  if (!candidates.length || (needFailure && !failed.length)) return noResult;
  // Diagnose failed commands only. A repair must recheck successful siblings.
  const group = explicitGroup || (!kinds.length && !(intent === 'rerun' && failedOnly));
  const selected = intent === 'explain' || (!group && needFailure) ? failed : candidates;
  if (selected.length > (group ? MAX_SOURCE_QUOTES : 1)) return ambiguous;
  if (
    (intent === 'repair' || intent === 'rerun') &&
    new Set(selected.map((row) => row.kind)).size !== selected.length
  )
    return ambiguous;
  const diagnosis =
    intent === 'explain' && (explicitGroup === 'explain' || (!kinds.length && candidates.length > 1));
  return { selected, diagnosis, scope: diagnosis ? candidates : selected };
}

/** A generated turn may own a check only when it is a verified continuation
 * of an ordinary user turn. Receipts still have to belong to this reply. */
function resumedUserTurn(session: AgentSession, index: number) {
  const request = session.messages[index - 1];
  const reply = session.messages[index];
  if (
    !reply.assistedExecution ||
    !reply.taskOriginId ||
    !reply.projectChecks?.length ||
    request.executionId !== reply.executionId ||
    request.sourceQuotes?.length
  )
    return false;
  const origin = session.messages.findIndex((message) => message.id === reply.taskOriginId);
  if (origin < 0 || origin >= index - 1) return false;
  const task = session.messages[origin];
  const first = session.messages[origin + 1];
  return (
    task.role === 'user' &&
    !task.inherited &&
    !task.inputContext?.generated &&
    !task.sourceContext &&
    !task.inputContext?.skillId &&
    first.role === 'assistant' &&
    !first.inherited &&
    !first.wrongAction &&
    first.executionId === task.executionId
  );
}

/** Reconstruct the exact scope at each intervening side question. A saved
 * subset or an older, unrelated turn cannot silently replace that scope. */
export function checkFollowUp(
  session: AgentSession,
  prompt: string,
  mode: ExecutionMode
): CheckFollowUp | { issue: string } | undefined {
  if (!['auto', 'safe_code', 'chat', 'computer_use'].includes(mode) || session.tabHandoffOrigin) return;
  const question = checkQuestion(prompt);
  const intent = question === 'exit' ? 'status' : (question ?? linkedCheckIntent(prompt));
  if (!intent || (!question && mode === 'chat')) return;

  const { messages } = session;
  const chain: Array<{ prompt: string; quotes: TerminalQuote[]; intent: 'status' | 'explain' }> = [];
  let index = messages.length - 1;
  for (; index > 0; index -= 2) {
    const reply = messages[index];
    const request = messages[index - 1];
    if (
      reply.role !== 'assistant' ||
      reply.inherited ||
      request.role !== 'user' ||
      request.inherited ||
      request.sourceContext ||
      (request.inputContext?.generated && !resumedUserTurn(session, index)) ||
      request.inputContext?.skillId ||
      reply.wrongAction ||
      reply.interruptedOnShutdown
    )
      return chain.length ? stale : undefined;
    const previous = request.executionMode === 'chat' && checkQuestion(request.content);
    if (
      (reply.runStatus !== 'answered' &&
        !(
          reply.runStatus === 'needs_verification' &&
          previous === 'explain' &&
          request.sourceQuotes?.every((q) => 'kind' in q && q.kind === 'terminal' && q.diagnosis)
        )) ||
      reply.toolCalls?.length ||
      !previous ||
      !request.sourceQuotes?.length ||
      !request.sourceQuotes.every(
        (q): q is TerminalQuote => 'kind' in q && q.kind === 'terminal' && !!q.followUp
      )
    )
      break;
    if (request.sourceQuotes.length > MAX_SOURCE_QUOTES) return stale;
    chain.push({
      prompt: request.content,
      quotes: request.sourceQuotes,
      intent: previous === 'exit' ? 'status' : previous
    });
  }
  const owner = messages[index];
  if (
    index < 1 ||
    !owner?.projectChecks?.length ||
    !['completed', 'needs_verification', 'partially_completed'].includes(owner.runStatus ?? '')
  )
    return chain.length ? stale : undefined;

  const prior: CheckFollowUp['prior'] = [];
  let rows = owner.projectChecks;
  for (const step of chain.reverse()) {
    const expected = selection(rows, step.prompt, step.intent);
    if ('issue' in expected || expected.selected.length !== step.quotes.length) return stale;
    // Older sessions could answer an implicit "why?" about one failure.
    // They retained passing siblings only after a prior group question.
    const legacy =
      expected.diagnosis &&
      step.quotes.length === 1 &&
      step.quotes[0].diagnosis === undefined &&
      !checkGroupIntent(step.prompt);
    const items = collectEvidence(
      session,
      owner.id,
      expected.selected,
      step.intent,
      expected.diagnosis && !legacy
    );
    if (!Array.isArray(items)) return items;
    rows = legacy && !prior.length ? expected.selected : expected.scope;
    for (const [position, quote] of step.quotes.entries()) {
      const item = items[position];
      if (!sameCheckRange(item.range, quote)) return stale;
      prior.push({ digest: quote.digest, payload: item.payload });
    }
  }
  const result = selection(rows, prompt, intent);
  if ('issue' in result) return result;
  const items = collectEvidence(session, owner.id, result.selected, intent, result.diagnosis);
  if (!Array.isArray(items)) return items;
  return { items, prior, intent };
}
