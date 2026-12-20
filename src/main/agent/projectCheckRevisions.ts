import { splitShellSegments } from './execPolicy';
import type { VerifyCheckKind } from './tools/codexVerifyAndReview';

export interface CheckTarget {
  kind: VerifyCheckKind;
  command?: string;
}

type Amendment =
  | { action: 'withdrawActive' }
  | { action: 'withdraw'; target: CheckTarget }
  | { action: 'add'; target: CheckTarget }
  | { action: 'replace'; target: CheckTarget; previous?: CheckTarget; only?: boolean }
  | { action: 'other'; clause: string };

const names: Array<[VerifyCheckKind, RegExp]> = [
  [
    'test',
    /^(?:(?:自动化|单元|项目|全部|所有|回归|集成)?测试|单测|(?:the |all |unit )?tests?|test suite)$/iu
  ],
  ['lint', /^(?:静态检查|lint)$/iu],
  ['build', /^(?:项目构建|构建|(?:the )?build)$/iu],
  ['typecheck', /^(?:类型检查|类型校验|type[- ]?check(?:ing)?)$/iu]
];

/** Keep a leading stop separate from a follow-up question about the failure.
 * Explanations, quoted examples and conditional requests must stay intact. */
export function separateStopRequest(text: string) {
  if (
    !/^\s*(?:请|先|暂时|现在|这次|立即|马上)*(?:别|不要|取消|停止|暂停|无需|不再|不必|不用|禁止|跳过)/u.test(
      text
    )
  )
    return text;
  return text.replace(
    /^([^，,；;。！？!?\n“「"\x60]+)[，,；;]\s*(?=(?:请|先|帮我|只)*(?:看|查|检查|分析|排查|解释|告诉我|说明))/u,
    '$1。'
  );
}

/** Interpret only user directives. Never derive an executable from a model call or a tool result. */
export function checkAmendments(
  instruction: string,
  classify: (command: string) => VerifyCheckKind | undefined
): Amendment[] {
  const target = (raw: string): CheckTarget | undefined => {
    const command = raw
      .trim()
      .replace(
        /^(?:只(?:需|要)?|仅(?:需|要)?)?(?:再)?(?:运行|执行|跑|做|(?:run|execute|running|executing)\s+)?\s*/iu,
        ''
      )
      .replace(/(?:了|\s+instead)$/iu, '')
      .trim()
      .replace(/^(?:\x60([^\x60]+)\x60|"([^"]+)"|'([^']+)'|“([^”]+)”)$/u, '$1$2$3$4');
    for (const [kind, pattern] of names) {
      if (pattern.test(command)) return { kind };
    }
    const kind = classify(command);
    if (
      kind &&
      !/[\u3400-\u9fff“”「」]|\s(?:and|or|then|instead)\s/iu.test(command.replace(/"[^"]*"|'[^']*'/gu, ''))
    )
      return { kind, command };
  };
  const amendments: Amendment[] = [];
  // Keep the second half of a quoted example or hypothetical out of the directive parser too.
  let withdrawn = false;
  const text = separateStopRequest(instruction)
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/gu, '…')
    .replace(/“[^”]*[，,；;][^”]*”|「[^」]*[，,；;][^」]*」|"[^"]*[，,；;][^"]*"/gu, '…')
    .replace(/\.(?=\s+[A-Z])/gu, '。');
  for (const sentence of text.match(/[^。！？!?\n]+[。！？!?]?/gu) ?? []) {
    if (
      /[?？]|(?:如果|假如|例如|比如|示例|举例|解释|是否|能否|为什么|怎么办|如何)|\b(?:if|example|explain|why|should|how|what|could we)\b/iu.test(
        sentence
      )
    )
      continue;
    for (const clause of sentence.split(/[，,；;]/u)) {
      const part = clause
        .trim()
        .replace(/[.。！!]$/u, '')
        .replace(/^(?:请|先|现在|这次|暂时|立即|马上|还是|同时|还要|还需要|继续|(?:please|also)\s+)+/iu, '');
      if (!part) continue;
      const stop =
        /^(?:取消|停止|暂停|终止|跳过|别|不要|不用|不再|无需|不必|禁止|不(?=跑|执行|运行)|(?:cancel|skip|stop|do not|don't|never)\b)\s*(.*)$/iu.exec(
          part
        );
      if (stop) {
        if (
          /^(?:(?:当前|正在运行|这条|这个)?(?:的)?(?:命令|检查)(?:了)?|(?:the current |this )?(?:command|check))$/iu.test(
            stop[1]
          )
        ) {
          amendments.push({ action: 'withdrawActive' });
          withdrawn = true;
          continue;
        }
        const item = target(stop[1]);
        if (item) {
          amendments.push({ action: 'withdraw', target: item });
          withdrawn = true;
        }
        continue;
      }
      const change =
        /^(?:把|将)?(.*?)(?:改为|改成|改回|换成|换为|改用|改跑)\s*(.+)$/u.exec(part) ??
        /^(?:replace|change|switch)\s+(?:(.*?)\s+)?(?:with|to)\s+(.+)$/iu.exec(part);
      if (change) {
        const previous = change[1]?.trim() ? target(change[1]) : undefined;
        const next = target(change[2]);
        if (next && (!change[1]?.trim() || previous)) {
          amendments.push(
            withdrawn && !previous
              ? { action: 'add', target: next }
              : { action: 'replace', previous, target: next }
          );
        }
        continue;
      }
      const exclusive = /^(?:只|仅|only (?:run|execute) |(?:run|execute) only )/iu.test(part);
      const directive = part.replace(/^(?:only (run|execute)|(run|execute) only) /iu, '$1$2 ');
      const item = /^(?:只(?:需|要)?|仅(?:需|要)?)?(?:再)?(?:运行|执行|跑|做|(?:run|execute)\s+)/iu.test(
        directive
      )
        ? target(directive)
        : undefined;
      if (!item) amendments.push({ action: 'other', clause: part });
      else if (exclusive) amendments.push({ action: 'replace', target: item, only: true });
      else if (!withdrawn && /\s+instead$/iu.test(part)) amendments.push({ action: 'replace', target: item });
      else amendments.push({ action: 'add', target: item });
    }
  }
  return amendments;
}

/** Inspect each executable in a shell chain without treating printed command examples as executions. */
export function checkCommands(command: string): string[] {
  return splitShellSegments(command).flatMap((segment) => {
    const text = segment
      .trim()
      .replace(/^\(+\s*/u, '')
      .replace(/\)+$/u, '')
      .replace(/^(?:(?:exec|command|env|corepack)\s+|[a-z_]\w*=\S+\s+)+/iu, '')
      .replace(/^(?:[^\s/]+\/|\/)+(?=(?:npm|pnpm|yarn|bun|node|npx)\b)/u, '')
      .replace(/^(npm|pnpm|yarn|bun)(?:\.cmd)?\s+(?:--?\S+\s+)+/u, '$1 ')
      .replace(/^npm(?:\.cmd)?\s+(?:t|tst)(?=\s|$)/u, 'npm test');
    const shell = /^(?:bash|zsh|sh)\s+-[a-z]*c\s+(['"])(.*)\1$/su.exec(text);
    return shell ? splitShellSegments(shell[2]) : [text];
  });
}
