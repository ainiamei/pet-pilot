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
import { isTerminalDetail, MAX_DIAGNOSTIC_CHARS } from './terminalDetail';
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
  if (group === 'status' || group === 'exit') return group;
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
function diagnosticRange(text: string, count: number) {
  const limit = Math.min(MAX_DIAGNOSTIC_CHARS, Math.floor(MAX_QUOTE_CHARACTERS / count));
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
  count: number,
  diagnostic: boolean
): Evidence | undefined {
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
  // A group uses only bounded summaries. Its repair starts by collecting fresh
  // diagnostics for every command, without loading archived terminal details.
  const detail =
    count === 1 && diagnostic && isTerminalDetail(log.detail) ? log.detail.diagnostic : undefined;
  const range: TerminalRange = detail
    ? { ...target, detail: true, start: detail.start, end: detail.end }
    : { ...target, ...diagnosticRange(terminalText(log.output), count) };
  try {
    const payload = range.detail
      ? terminalQuoteVersion(session, range)
      : terminalQuoteProof(session, range).payload;
    return { range, payload, command: log.command };
  } catch {
    return;
  }
}

export function sameCheckRange(a: TerminalRange, b: TerminalRange) {
  return (
    a.sessionId === b.sessionId &&
    a.messageId === b.messageId &&
    a.logId === b.logId &&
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
  // Keep previously green siblings for a repair or a group status question.
  // A request to explain one failure or rerun only failures never widens.
  const group =
    explicitGroup || (!kinds.length && intent !== 'explain' && !(intent === 'rerun' && failedOnly));
  const selected = !group && needFailure ? failed : candidates;
  if (selected.length > (group ? MAX_SOURCE_QUOTES : 1)) return ambiguous;
  if (
    (intent === 'repair' || intent === 'rerun') &&
    new Set(selected.map((row) => row.kind)).size !== selected.length
  )
    return ambiguous;
  return selected;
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
      reply.runStatus !== 'answered' ||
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
    if (!Array.isArray(expected) || expected.length !== step.quotes.length) return stale;
    // An unqualified “why?” can explain one failure without retiring the
    // passing siblings from the group the user just reviewed.
    const explainingGroup =
      step.intent === 'explain' && prior.length > 0 && !checkTarget(step.prompt).kinds.length;
    if (!explainingGroup) rows = expected;
    for (const [position, quote] of step.quotes.entries()) {
      const item = evidence(
        session,
        owner.id,
        expected[position],
        expected.length,
        step.intent === 'explain'
      );
      if (!item || !sameCheckRange(item.range, quote)) return stale;
      prior.push({ digest: quote.digest, payload: item.payload });
    }
  }
  const selected = selection(rows, prompt, intent);
  if (!Array.isArray(selected)) return selected;
  const diagnostic = intent === 'repair' || intent === 'explain';
  const items: Evidence[] = [];
  for (const row of selected) {
    const item = evidence(session, owner.id, row, selected.length, diagnostic);
    if (!item || items.some((other) => other.range.logId === item.range.logId)) return stale;
    if (selected.length === 1 && !item.range.end && diagnostic)
      return { issue: '本次检查没有输出，请补充报错或指定要检查的文件。' };
    items.push(item);
  }
  return { items, prior, intent };
}
