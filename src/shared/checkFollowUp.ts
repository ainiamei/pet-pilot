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
import type { TerminalQuote } from './sourceQuote';
import type { AgentSession, ExecutionMode, ProjectCheck } from './types';

type Action = 'repair' | 'rerun';
type FollowUp = {
  range: TerminalRange;
  payload: string;
  command: string;
  previousDigest?: string;
  previousPayload?: string;
  intent: Action | 'status' | 'explain';
};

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

/** Match the same normalized words used by the action parser, including full-width input. */
export function checkTarget(prompt: string) {
  const text = instruction(prompt);
  const zh = text.replace(/ /g, '');
  const kinds: Array<NonNullable<ProjectCheck['kind']>> = [];
  if (/测试|用例|单测|再测/u.test(zh) || /\b(?:tests?|retest)\b/iu.test(text)) kinds.push('test');
  if (/构建/u.test(zh) || /\bbuild\b/iu.test(text)) kinds.push('build');
  if (/类型检查/u.test(zh) || /\btypecheck\b/iu.test(text)) kinds.push('typecheck');
  if (/静态检查|lint/iu.test(zh)) kinds.push('lint');
  return { kinds, failed: /失败|\bfailed\b/iu.test(text) };
}

/** Keep one contiguous, inspectable excerpt. Preserve UTF-16 offsets, including non-BMP output. */
function diagnosticRange(text: string) {
  const limit = MAX_DIAGNOSTIC_CHARS;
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

/** A side question may retain its own reference. Never walk past an unrelated turn to find a command. */
export function checkFollowUp(
  session: AgentSession,
  prompt: string,
  mode: ExecutionMode
): FollowUp | { issue: string } | undefined {
  if (!['auto', 'safe_code', 'chat', 'computer_use'].includes(mode) || session.tabHandoffOrigin) return;
  const question = checkQuestion(prompt);
  const intent = question === 'exit' ? 'status' : (question ?? linkedCheckIntent(prompt));
  if (!intent || (!question && mode === 'chat')) return;
  const { messages } = session;
  let reply = messages.at(-1);
  const request = messages.at(-2);
  if (
    !reply ||
    reply.role !== 'assistant' ||
    reply.inherited ||
    !request ||
    request.role !== 'user' ||
    request.inherited ||
    request.sourceContext ||
    request.inputContext?.generated ||
    request.inputContext?.skillId
  )
    return;

  let linked: TerminalQuote | undefined;
  if (
    reply.runStatus === 'answered' &&
    request.executionMode === 'chat' &&
    !reply.toolCalls?.length &&
    checkQuestion(request.content) &&
    request.sourceQuotes?.length === 1
  ) {
    const quote = request.sourceQuotes[0];
    if ('kind' in quote && quote.kind === 'terminal' && quote.followUp) {
      if (quote.sessionId !== session.id) return stale;
      linked = quote;
      reply = messages.find((message) => message.id === quote.messageId);
      if (!reply || reply.role !== 'assistant' || reply.inherited) return stale;
    }
  }
  if (
    !reply.projectChecks?.length ||
    !['completed', 'needs_verification', 'partially_completed'].includes(reply.runStatus ?? '') ||
    reply.interruptedOnShutdown ||
    reply.wrongAction
  )
    return;
  const { kinds, failed: failedOnly } = checkTarget(prompt);
  if (kinds.length > 1) return { issue: '这条请求涉及多种检查，请分别指定要修复和复验的检查。' };
  const [kind] = kinds;
  const candidates = reply.projectChecks.filter(
    (row) => (!kind || row.kind === kind) && (!linked || row.logId === linked.logId)
  );
  const failed = candidates.filter((row) => row.status === 'failed');
  const selected =
    intent === 'repair' || intent === 'explain' || (intent === 'rerun' && failedOnly) ? failed : candidates;
  if (selected.length > 1) return ambiguous;
  const [row] = selected;
  if (!row) return { issue: '上一轮没有匹配的检查结果，请明确要核对的命令。' };
  if (!row.logId || !row.kind || row.kind === 'custom' || !['passed', 'failed'].includes(row.status))
    return stale;
  const target = { sessionId: session.id, messageId: reply.id, logId: row.logId };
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
    return stale;
  const summary = { ...target, ...diagnosticRange(terminalText(log.output)) };
  const diagnostic = isTerminalDetail(log.detail) ? log.detail.diagnostic : undefined;
  function evidence(includeDiagnostic: boolean): TerminalRange {
    return includeDiagnostic && diagnostic
      ? { ...target, detail: true, start: diagnostic.start, end: diagnostic.end }
      : summary;
  }
  // Status and reruns stay usable without opening any extended output. A
  // preceding side question can therefore have a different, independently
  // verifiable range for the very same attempt.
  const range = evidence(intent === 'repair' || intent === 'explain');
  if (!range.end && (intent === 'repair' || intent === 'explain'))
    return { issue: '本次检查没有输出，请补充报错或指定要检查的文件。' };
  const payloadFor = (selection: TerminalRange) =>
    selection.detail
      ? terminalQuoteVersion(session, selection)
      : terminalQuoteProof(session, selection).payload;
  try {
    let previousPayload: string | undefined;
    if (linked) {
      const prior = evidence(checkQuestion(request.content) === 'explain');
      if (linked.detail !== prior.detail || linked.start !== prior.start || linked.end !== prior.end)
        return stale;
      previousPayload = payloadFor(prior);
    }
    const payload = payloadFor(range);
    return { range, payload, command: log.command, intent, previousDigest: linked?.digest, previousPayload };
  } catch {
    return stale;
  }
}
