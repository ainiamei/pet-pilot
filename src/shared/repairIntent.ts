type Check = 'test' | 'lint' | 'build' | 'typecheck';

// Replace only one check family at a time. A second, different check, a named
// runner or a file filter will leave unmatched words in the request.
const subjects: ReadonlyArray<readonly [Check, RegExp]> = [
  ['test', /(?:单元|自动化)?测试(?:用例)?|单测|\b(?:(?:unit|automated) )?test(?: suite|s)?\b/giu],
  ['lint', /(?:代码)?静态检查|\blint(?:ing| checks?)?\b/giu],
  ['build', /构建|\bbuild\b/giu],
  ['typecheck', /类型(?:检查|校验)|\btype[ -]?check(?:ing|s)?\b/giu]
];

const polite = /^(?:请|麻烦)?(?:帮我)?(?:直接)?/u;

function chineseRepair(text: string, kind: Check): boolean {
  if (kind !== 'test' && text.includes('用例')) return false;
  const request = text
    .replace(/ /g, '')
    .replace(polite, '')
    .replace(
      /(?:当前|这个|本)?(?:项目|代码库|仓库)(?:中|里)?的?(?=(?:所有|全部|这些)?(?:@|失败的|未通过的|没通过的|报错的))/gu,
      ''
    )
    .replace(
      /[,。]?(?:并且?|然后)?(?:再)?(?:验证|重新验证|复验|重新运行|重新执行|重跑|再跑)(?:一下|一次|一遍)?@?(?:一下|一次|一遍)?$/u,
      ''
    );
  const run =
    /^(?:先)?(?:运行|执行|跑|跑完)(?:一遍|一下|一次|下)?(?:所有|全部)?@(?:一遍|一下|一次)?(?:后|之后)?[,。]?(?:并且?|再|然后|接着)?/u.exec(
      request
    );
  const failed = /^@(?:失败|出错|报错|不通过|没通过|未通过)(?:了)?[,。]?/u.exec(request);
  const action = request.slice(run?.[0].length ?? failed?.[0].length ?? 0).replace(polite, '');
  const verb = /^(?:修复|修好|修正|修一下|解决)(?:一下)?(.*)$/u.exec(action);
  const reversed = /^(?:把|将)(.+?)(?:修好|修复|修正|解决)(?:一下)?$/u.exec(action);
  const target = verb?.[1] ?? reversed?.[1];
  if (target === undefined) return false;
  const issue = target.replace(/^(?:所有|全部|这些|这个)的?/u, '');
  if (
    /^(?:(?:失败|出错|报错|没通过|未通过|不通过)的?@|@中?的?(?:失败|错误|报错|失败用例|失败项)(?:的问题)?)$/u.test(
      issue
    )
  )
    return true;
  if (!run && !failed) return false;
  if (failed && (target === '' || target === '它')) return true;
  return /^(?:错误|报错|失败项|失败用例|失败的用例|问题)$/u.test(issue);
}

function englishRepair(text: string): boolean {
  const request = text
    .replace(/^please /u, '')
    .replace(
      /(?:,? and(?: then)?|, then|,|\. then) (?:(?:rerun|re-run|recheck|retest|verify)(?: (?:them|it|(?:the |these |the same )?@))?(?: again)?|run (?:them|it|(?:the )?@) again)$/u,
      ''
    )
    .replace(/ in (?:this|the current) (?:project|repo|repository|codebase)$/u, '');
  const run = /^(?:first )?(?:run|execute) (?:all )?(?:the )?@(?:,? and(?: then)?|, then|,|\. then) /u.exec(
    request
  );
  const failed = /^(?:the )?@ (?:failed|(?:is|are) failing|(?:has|have) failed)[,.] /u.exec(request);
  const action = request.slice(run?.[0].length ?? failed?.[0].length ?? 0);
  const verb = /^(?:please )?(?:fix|repair|resolve) (.+)$/u.exec(action);
  if (!verb) return false;
  const target = verb[1].replace(/^(?:all )?(?:the |any )?/u, '');
  if (/^(?:(?:failing|failed|broken) @|@ (?:failures?|errors?))$/u.test(target)) return true;
  if (!run && !failed) return false;
  return /^(?:failures?|errors?|issues?)$/u.test(target) || (!!failed && /^(?:it|them|this)$/u.test(verb[1]));
}

/** Recognize explicit project repair instructions only. Command discovery,
 * approval and confirmation of an actual failure are separate decisions. */
export function repairIntent(prompt: string): Check | undefined {
  if (typeof prompt !== 'string' || prompt.length > 240 || /[\r\n\u2028\u2029]/u.test(prompt)) return;
  const text = prompt
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[ \t]+/gu, ' ')
    .replace(/[。.!]+$/u, '')
    .trimEnd();
  if (!text || text.includes('@')) return;
  for (const [kind, subject] of subjects) {
    const request = text.replace(subject, '@');
    if (request !== text && (chineseRepair(request, kind) || englishRepair(request))) return kind;
  }
}
