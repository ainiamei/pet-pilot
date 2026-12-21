type Check = 'test' | 'lint' | 'build' | 'typecheck';

// Match only generic project checks. Explicit runner names and file filters
// remain in the text, where they prevent an automatic match.
const subjects: ReadonlyArray<readonly [Check, RegExp]> = [
  ['test', /(?:单元|自动化)?测试(?:用例)?|单测|\b(?:(?:unit|automated) )?test(?: suite|s)?\b/giu],
  ['lint', /(?:代码)?静态检查|\blint(?:ing| checks?)?\b/giu],
  ['build', /构建|\bbuild\b/giu],
  ['typecheck', /类型(?:检查|校验)|\btype[ -]?check(?:ing|s)?\b/giu]
];

const polite = /^(?:请|麻烦)?(?:帮我)?(?:直接)?/u;

function chineseRepair(text: string, checks: Check[]): boolean {
  if (!checks.includes('test') && text.includes('用例')) return false;
  let request = text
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
  if (checks.length > 1) {
    request = request
      .replace(/[,。]?(?:并且?|然后)?(?:再)?(?:确保|确认|保证|验证)@(?:都|均)?通过$/u, '')
      .replace(/^@(?:都|均)/u, '@');
    // "运行 A，修复 B 错误" does not authorize repairing A.
    if (request.indexOf('@') !== request.lastIndexOf('@')) return false;
  }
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
  if (checks.length > 1 && issue === '@') return true;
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

function englishRepair(text: string, checks: Check[]): boolean {
  let request = text
    .replace(/^please /u, '')
    .replace(
      /(?:,? and(?: then)?|, then|,|\. then) (?:(?:rerun|re-run|recheck|retest|verify)(?: (?:them|it|(?:the |these |the same )?@))?(?: again)?|run (?:them|it|(?:the )?@) again)$/u,
      ''
    )
    .replace(/ in (?:this|the current) (?:project|repo|repository|codebase)$/u, '');
  if (checks.length > 1) {
    request = request.replace(
      /(?:,? and(?: then)?|, then|,|\. then) (?:ensure|make sure|verify)(?: that)? (?:the )?@ (?:(?:both|all) )?pass(?:es)?$/u,
      ''
    );
    if (request.indexOf('@') !== request.lastIndexOf('@')) return false;
  }
  const run = /^(?:first )?(?:run|execute) (?:all )?(?:the )?@(?:,? and(?: then)?|, then|,|\. then) /u.exec(
    request
  );
  const failed = /^(?:the )?@ (?:failed|(?:is|are) failing|(?:has|have) failed)[,.] /u.exec(request);
  const action = request.slice(run?.[0].length ?? failed?.[0].length ?? 0);
  const verb = /^(?:please )?(?:fix|repair|resolve) (.+)$/u.exec(action);
  if (!verb) return false;
  const target = verb[1].replace(/^(?:all )?(?:the |any )?/u, '');
  if (checks.length > 1 && target === '@') return true;
  if (/^(?:(?:failing|failed|broken) @|@ (?:failures?|errors?))$/u.test(target)) return true;
  if (!run && !failed) return false;
  return /^(?:failures?|errors?|issues?)$/u.test(target) || (!!failed && /^(?:it|them|this)$/u.test(verb[1]));
}

function normalizedRequest(prompt: string) {
  if (typeof prompt !== 'string' || prompt.length > 240 || /[\r\n\u2028\u2029]/u.test(prompt)) return;
  const text = prompt
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[ \t]+/gu, ' ')
    .replace(/[。.!]+$/u, '')
    .trimEnd();
  if (!text || text.includes('@')) return;
  return text;
}

function checkRequest(prompt: string, intent: 'repair' | 'add') {
  const text = normalizedRequest(prompt);
  if (!text) return;
  const matches = subjects
    .flatMap(([kind, subject]) =>
      Array.from(text.matchAll(subject), (match) => ({ kind, start: match.index, length: match[0].length }))
    )
    .sort((a, b) => a.start - b.start);
  if (!matches.length) return;
  const checks = [...new Set(matches.map((match) => match.kind))];
  // Keep a coordinated list as one grammatical subject. Each other clause
  // must match the full repair or verification grammar on its own.
  let request = '';
  let end = 0;
  for (const { start, length } of matches) {
    const gap = text.slice(end, start);
    if (
      !end ||
      (intent === 'repair' && checks.length === 1) ||
      !/^(?: *(?:、|,|和|与|及|以及) *|(?:,? and|,) (?:the )?)$/u.test(gap)
    )
      request += gap + '@';
    end = start + length;
  }
  request += text.slice(end);
  return { request, checks };
}

/** Return each explicitly requested check once, in order of first mention.
 * Command discovery, approval and confirmation of a failure remain separate. */
export function repairPlan(prompt: string): Check[] | undefined {
  const parsed = checkRequest(prompt, 'repair');
  if (!parsed) return;
  const { request, checks } = parsed;
  if (chineseRepair(request, checks) || englishRepair(request, checks)) return checks;
}

const afterFixZh =
  /^(?:在)?(?:(?:修完|修好|改完|修复完成|修改完成)(?:之后|以后|后)?|(?:修复|修改)(?:之后|以后|后)),?/u;
const afterFixEn = /^after (?:the )?(?:fix|repair|changes?),? /u;

function directiveText(request: string) {
  return {
    zh: request
      .replace(/ /gu, '')
      .replace(polite, '')
      .replace(
        /(?:[,。]|,?(?:并且?|然后))(?:完成后|跑完后|结束后)?(?:请|再)?(?:告诉我|向我汇报|汇报)(?:运行|执行|检查)?结果$/u,
        ''
      ),
    en: request
      .replace(/^please /u, '')
      .replace(/’/gu, "'")
      .replace(/(?:,? and(?: then)?|, then) (?:report|show me|tell me) (?:the )?results?$/u, '')
  };
}

/** Match one additive instruction around a single check or coordinated list.
 * Plain "add tests" can mean writing tests rather than running them. */
function isAddition(request: string, testsOnly: boolean) {
  const { zh, en } = directiveText(request);
  const rest = zh
    .replace(afterFixZh, '')
    .replace(/^(?:另外|顺便|同时|额外),?/u, '')
    .replace(/^(?:也要|也请|也|还要|还需要|再|一并|别忘了)/u, '');
  const action = rest.replace(/^帮我/u, '');
  if (rest !== zh) {
    if (/^(?:跑|执行|运行|验证)(?:一下|一次|一遍|下)?@(?:一下|一次|一遍)?$/u.test(action)) return true;
    if (/^(?:确保|保证|确认|验证)@(?:都|均)?通过$/u.test(action)) return true;
  }
  if (/^(?:把|将)?@也(?:要|请)?(?:跑|执行|运行|验证)(?:一下|一次|一遍|下)?$/u.test(action)) return true;
  if (/^@也(?:要|得|必须)通过$/u.test(action)) return true;
  if (/^(?:加上|加|增加|添加)(?:一个|一项)?@检查$/u.test(action)) return true;
  if (!testsOnly && /^(?:(?:加上|追加|补上|增加|添加|加一个|加一项)@|(?:把|将)?@也加上)$/u.test(action))
    return true;

  const verb = en
    .replace(afterFixEn, '')
    .replace(/^(?:also |don't forget to )/u, '')
    .replace(/ (?:too|as well)$/u, '');
  if (verb !== en) {
    if (/^(?:run|execute|verify) (?:the |a )?@$/u.test(verb)) return true;
    if (/^(?:ensure|make sure)(?: that)? (?:the )?@ (?:(?:both|all) )?pass(?:es)?$/u.test(verb)) return true;
  }
  return /^(?:include|add) (?:the |a )?@ (?:checks?|to the checks)$/u.test(verb);
}

/** An amendment can add a check to an existing task, never authorize a repair. */
export function additionalChecks(prompt: string): Check[] | undefined {
  const parsed = checkRequest(prompt, 'add');
  if (!parsed) return;
  const { request, checks } = parsed;
  if (isAddition(request, checks.length === 1 && checks[0] === 'test')) return checks;
}

/** Only a literal, argument-free package script may be proposed for binding.
 * The caller still has to verify it against this project's actual command. */
export function additionalCommands(prompt: string): { kind: Check; command: string }[] | undefined {
  const text = normalizedRequest(prompt);
  if (!text) return;
  // Match the original, before any case, width or spacing normalization.
  const script = /(\x60?)((?:npm|pnpm|bun|yarn) run [a-z]+|(?:npm|pnpm|yarn) test)\1/u.exec(prompt);
  if (!script || !text.includes(script[0])) return;
  const command = script[2];
  const kind = subjects.find(([name]) => command.endsWith(' ' + name))?.[0];
  if (kind && isAddition(text.replace(script[0], '@'), false)) return [{ kind, command }];
}

/** A timing phrase alone cannot schedule a command. Validate the full
 * amendment, including any literal script, before deferring its checks. */
export function afterRepair(prompt: string): boolean {
  const text = normalizedRequest(prompt);
  if (!text) return false;
  const { zh, en } = directiveText(text);
  if (!afterFixZh.test(zh) && !afterFixEn.test(en)) return false;
  return Boolean(additionalCommands(prompt) || additionalChecks(prompt));
}

/** Detect a requested extra check with unhandled scope. Only a reason to
 * pause for clarification, never a source of commands or authorization. */
export function ambiguousAddition(prompt: string): boolean {
  if (
    typeof prompt !== 'string' ||
    prompt.length > 240 ||
    additionalCommands(prompt) ||
    additionalChecks(prompt)
  )
    return false;
  // A filter such as --grep @slow or a second line must not hide the request.
  // These substitutions are for detecting scope only, never for binding it.
  const parsed = checkRequest(
    prompt
      .trim()
      .replace(/[@＠]/gu, '…')
      .replace(/[\r\n\u2028\u2029]+/gu, ';'),
    'add'
  );
  if (!parsed) return false;
  const { request, checks } = parsed;
  if (
    /[?吗]|如何|怎么|怎样|为何|多久|多少|是否|什么|能否|有没有|会不会|要不要|可不可以|行不行|如果|例如|比如|示例|例子|举例|假如|(?:^|[ ,;])(?:if|why|how|what|could|should|would|example)\b/u.test(
      request
    ) ||
    /撤回|取消|停止|暂停|改为|换成|改成|改跑|算了|(?:只|仅|不用|不要|别)(?:再)?(?:运行|跑|执行|@)|(?:^|[ ,;])(?:instead|cancel|stop|skip|replace|switch|only run|run only|do not run|don['’]t run)\b/u.test(
      request
    )
  )
    return false;
  // Require a positive directive through the first check. The rest may be
  // an argument, a constraint or a second request that needs clarification.
  const marker = request.indexOf('@');
  const prefix = request.slice(0, marker);
  const lead = prefix.replace(/\x60?(?:p?npm|bun|yarn)(?:\.cmd)? (?:run(?:-script)? )?$/u, '');
  const suffix = request.slice(marker + 1).replace(/^\x60/u, '');
  const clause = suffix
    .split(
      /[,;。:|&<>/\x60-]|并|然后|但|只|别|和|或| (?:and|but|with|without|in|on|for|or) | (?=[\w.@-]+(?:[/\\]|\.[a-z]))/u,
      1
    )[0]
    .trimEnd();
  if (lead === prefix && clause === suffix) return false;
  return isAddition(lead + '@' + clause, lead === prefix && checks.length === 1 && checks[0] === 'test');
}

/** Single-check callers must never silently drop part of a repair request. */
export function repairIntent(prompt: string): Check | undefined {
  const checks = repairPlan(prompt);
  if (checks?.length === 1) return checks[0];
}
