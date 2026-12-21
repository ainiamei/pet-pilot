// A read-only directive stops commands as well as mutations. A no-edit
// directive only leaves room for an explicitly retained, already bound check.
export type SteeringLimit = 'readOnly' | 'noEdits';

function directives(text: string) {
  const unquoted = text
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|~{3}[\s\S]*?(?:~{3}|$)|^[ \t]*>.*$/gmu, '…')
    .replace(/\x60[^\x60\n]*\x60|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'/gu, '…')
    .replace(/’/gu, "'")
    .replace(/\.(?=\s+|$)/gu, '。');
  return unquoted.split(/[。！!\n]/u).flatMap((sentence) => {
    // A condition or example can introduce several clauses. Ignore it before
    // looking for an instruction followed by a separate request for details.
    if (
      /如果|假如|假设|倘若|要是|例如|比如|举例|示例|\b(?:if|unless|suppose|example|assuming)\b/iu.test(
        sentence
      )
    )
      return [];
    const parts = sentence
      .split(/[，,；;]/u)
      .map((part) =>
        part
          .trim()
          .replace(
            /^(?:(?:麻烦|请|改为|先|现在|暂时|这次|立即|马上|接下来|后面|本轮)\s*|(?:please|now)\s+)+/iu,
            ''
          )
      );
    // "先别改，为什么失败？" suspends edits, but "先别改，是否合适？"
    // asks about the restriction itself. Do not split the latter into a ban.
    if (/[？?]|是否|\bshould\b/iu.test(sentence)) {
      const followUp = parts.findIndex((part) =>
        /^(?:(?:能否|可以|能不能|帮我|只|仅)*(?:为什么|原因|怎么回事|(?:说明|看出|分析|解释|告诉我|排查).*(?:原因|失败|错误|问题|为什么))|(?:why|what went wrong|how did|(?:can|could) you explain)\b)/iu.test(
          part
        )
      );
      if (followUp < 1) return [];
      parts.length = followUp;
    }
    return parts.filter((part) => !/[？?]|[吗呢]$|是否|\bshould\b/iu.test(part));
  });
}

/** Applied notes are replayed in order after recovery. This parser can
 * narrow permissions only. It never provides an executable or a path. */
export function steeringLimit(text: string, replacingScript = false): SteeringLimit | undefined {
  let limit: SteeringLimit | undefined;
  for (const clause of directives(text)) {
    if (replacingScript && /^(?:别|不要|不再|停止)(?:再)?执行原命令(?:了)?$/u.test(clause)) continue;
    // A combined command and write prohibition still applies when a later
    // instruction replaces the old script. Only the standalone form is waived.
    const commandClause = clause.replace(
      /(?:和|及|以及|或|、|与)(?:进行|执行)?(?:任何|所有|一切)?(?:写入|修改|改动|编辑|删除)(?:操作|文件|代码)?(?:了|吧)?$/u,
      ''
    );
    if (
      /^(?:只读(?:模式|操作|检查|分析)?|(?:只|仅)(?:需|要|需要)?(?:帮我)?(?:查看|分析|诊断|解释|说明|排查|告诉我原因|给出原因|给建议|看一下))[^吗？?]*$/u.test(
        clause
      ) ||
      /^(?:read[- ]only\b|(?:only|just) (?:read|analy[sz]e|explain|diagnose|investigate)\b)/iu.test(clause) ||
      /^(?:别|不要|不再|停止|禁止|不许|不用|无需|不要继续|请勿|勿)(?:再|继续)?(?:(?:执行|运行|跑)(?:原|任何|所有|一切|别的|其他|其它)?(?:操作|命令|脚本|检查)?|做任何操作)(?:了|吧)?$/u.test(
        commandClause
      ) ||
      /^(?:do not|don't|never|stop) (?:execute|executing|run|running)(?: (?:any(?:thing)?|any more|all|more))?(?: (?:scripts?|commands?|checks?))?(?: again)?$/iu.test(
        clause
      )
    )
      return 'readOnly';
    if (
      /^(?:别|不要|不用|无需|不再|停止|禁止|不许|勿)(?:再|继续)?(?:做任何|进行任何)?(?:动|碰|改|修改|更改|改动|变更|修复|编辑|写入|写|操作)(?:任何|所有|这些|我的|项目的?)?(?:文件|代码|源码|源代码|程序|内容|东西|操作)?(?:了|吧)?(?:(?:就|只)(?:需要?)?(?:分析|说明|解释).*)?$/u.test(
        clause
      ) ||
      /^(?:do not|don't|never|stop) (?:edit|modify|change|touch|write|editing|modifying|changing|writing|making changes)(?: (?:to )?(?:the |any |my )?(?:files?|(?:source )?code|anything|sources?))?(?: anymore| again| further)?$/iu.test(
        clause
      ) ||
      /^no (?:more )?(?:edits?|changes?|writes?)$/iu.test(clause)
    )
      limit = 'noEdits';
  }
  return limit;
}
