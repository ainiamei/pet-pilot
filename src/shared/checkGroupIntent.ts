import type { ProjectCheck } from './types';

type GroupIntent = 'status' | 'exit' | 'explain' | 'repair' | 'rerun';

/** Match the same normalized words used by the action parser, including full-width input. */
export function checkTarget(prompt: string) {
  const text =
    prompt.length > 240 || /[\r\n]/u.test(prompt)
      ? ''
      : prompt
          .trim()
          .normalize('NFKC')
          .replace(/[。.!]+$/u, '');
  const zh = text.replace(/ /g, '');
  const kinds: Array<NonNullable<ProjectCheck['kind']>> = [];
  if (/测试|用例|单测|再测/u.test(zh) || /\b(?:tests?|retest)\b/iu.test(text)) kinds.push('test');
  if (/构建/u.test(zh) || /\bbuild\b/iu.test(text)) kinds.push('build');
  if (/类型检查/u.test(zh) || /\btypecheck\b/iu.test(text)) kinds.push('typecheck');
  if (/静态检查|lint/iu.test(zh)) kinds.push('lint');
  return { kinds, failed: /失败|\bfailed\b/iu.test(text) };
}

// Only collapse an entire coordinated list. An unsupported label, a filter
// or a second instruction must survive and prevent a full-sentence match.
function questionSubject(text: string) {
  const { kinds } = checkTarget(text);
  if (!kinds.length) return text;
  if (kinds.length === 1) return '';
  const labels = text.replace(
    /(?:单元|自动化)?测试(?:用例)?|单测|构建|类型检查|(?:代码)?静态检查|\b(?:the )?(?:(?:unit )?tests?|build|typecheck|lint(?: checks?)?)\b/gu,
    '@'
  );
  const result = labels.replace(/@(?:(?: *(?:、|,|和|与|及|以及) *|,? and )@){1,3}/u, '#');
  return result.includes('@') ? '' : result;
}

// Group markers are required even when the reason itself is unambiguous.
// "Why did it fail?" stays on the single-check route.
function chineseExplanation(request: string) {
  const verb = /^(?:帮我)?(?:分别|逐项)?(?:解释|分析|说明)(?:一下|下)?(?:刚才的?|上次的?|上一轮的?)?/u.exec(
    request
  );
  const detail = request
    .slice(verb?.[0].length ?? 0)
    .replace(
      /(?:这些|[这那]?[几两][项条个]|它们|各项|每[项个]|所有|^全部|全部(?=检查|命令|失败项))(?:检查|命令|失败项)?/u,
      '#'
    );
  if (!/#|分别|各自|逐项|都|均|全部/u.test(detail) && !/分别|逐项/u.test(verb?.[0] ?? '')) return false;
  const subject = /^(?:#|检查|命令)(?:的)?/u.exec(detail);
  const reason = detail.slice(subject?.[0].length ?? 0).replace(/^(?:分别|各自|逐项)/u, '');
  if (subject && /^(?:原因(?:分别|各自)?是什么|是什么原因)$/u.test(reason)) return true;
  if (/^(?:失败|没通过|未通过|报错|错误)的?原因(?:分别|各自)?(?:是?什么)?$/u.test(reason)) return true;
  if (verb && /^(?:失败|报错|错误|原因)$/u.test(reason)) return true;
  if (/^(?:都|均)?(?:失败|没通过|未通过|报错|出错)了?,(?:为什么|为何|什么原因)$/u.test(reason)) return true;
  const why = /^(?:为什么|为何|怎么会|是?因为什么)(?:会)?/u.exec(reason);
  if (!why) return false;
  const outcome = reason.slice(why[0].length);
  const failure = subject ? outcome : outcome.replace(/^(?:#|检查|命令)/u, '');
  return /^(?:全都|都|均|分别|各自|全部)?(?:会)?(?:失败|没(?:有)?通?过|未通过|报错|出错)(?:了|的)?$/u.test(
    failure
  );
}

function chineseQuestion(text: string, questionMark: boolean) {
  const request = text
    .replace(/ /gu, '')
    .replace(
      /^(?:请问|请告诉我|帮我看一下|请帮我|请)?(?:刚才的?|上次的?|上一轮的?|之前的?|这次的?|现在)?/u,
      ''
    );
  if (chineseExplanation(request)) return 'explain';
  const group =
    /^(?:#|(?:这些|各项|每项|所有|全部)的?(?:检查|命令)?|(?:检查|命令)?(?=全都|都|全部|分别|各自))/u.exec(
      request
    );
  const tail = request.slice(group?.[0].length ?? 0);
  const which =
    /^(?:检查|命令)?(?:中|里|里面)?(?:还有|有)?哪(?:些|一?项|一?个|几项)(?:检查|命令)?还?(?:没(?:有)?通?过|未通过|不通过|通过|过|成功|失败|报错|出错)(?:了|的)?$/u;
  const reason = /,(?:分别|各自)?(?:为什么|为何|什么原因|原因是?什么)$/u.exec(tail);
  if (reason) {
    const first = tail.slice(0, reason.index);
    if (which.test(first) && /(?:没(?:有)?通?过|未通过|不通过|失败|报错|出错)(?:了|的)?$/u.test(first))
      return 'explain';
  }
  const clauses = tail.split(/[,、]/u);
  if (clauses.length <= 2 && clauses.every((clause) => which.test(clause))) return 'status';
  if (!group) return;
  const detail = tail.replace(/^(?:分别|各自|全都|都|均|全部)?的?/u, '');
  if (/^(?:退出码|返回码)(?:分别|各自|都)?(?:是)?(?:多少|什么|几)?$/u.test(detail)) return 'exit';
  if (/^(?:结果|状态|执行结果)?(?:分别|各自)?(?:怎么样|如何|是什么)$/u.test(detail)) return 'status';
  const outcome = /^(?:成功|通过|过|失败|结束|完成)了?(吗|没有|没)?$/u.exec(detail);
  if (outcome && (questionMark || outcome[1])) return 'status';
}

function englishExplanation(request: string) {
  if (
    /^(?:explain|analyze|diagnose|what caused) (?:each (?:failure|error)|(?:all |both |each of )?(?:the |these |those )?(?:# )?(?:failures|errors|fail(?:ed|ing) checks))$/u.test(
      request
    )
  )
    return true;
  const subject =
    /^why did (.+) fail$/u.exec(request) ??
    /^why didn't (.+) pass$/u.exec(request) ??
    /^what caused (.+) to fail$/u.exec(request) ??
    /^(?:explain|analyze) why (.+) failed$/u.exec(request);
  return (
    !!subject &&
    /^(?:they|these|those|both|each|each (?:check|command)|(?:(?:all|both|each)(?: of)? )?(?:the |these |those )?(?:(?:last|previous) )?(?:checks|commands|them|#))(?: both| all| each)?$/u.test(
      subject[1]
    )
  );
}

function englishQuestion(text: string) {
  const request = text.replace(/^please /u, '').replace(/’/gu, "'");
  const which =
    /^(?:what|which)(?: of (?:them|these|those|#)| (?:of (?:the|these|those) )?(?:(?:last|previous) )?(?:checks?|ones?|commands?|#))? (?:passed|succeeded|failed|did(?: not|n't) pass)$/u;
  const reason = /,? and why$/u.exec(request);
  if (reason) {
    const first = request.slice(0, reason.index);
    if (which.test(first) && / (?:failed|did(?: not|n't) pass)$/u.test(first)) return 'explain';
  }
  if (englishExplanation(request)) return 'explain';
  const clauses = request.split(/,? and /u);
  if (clauses.length <= 2 && clauses.every((clause) => which.test(clause))) return 'status';
  if (
    /^did (?:#|(?:all|both)(?: (?:of )?(?:the )?(?:checks|commands|them|#))?|they|everything) (?:all |both )?(?:pass|fail|succeed|finish)$/u.test(
      request
    ) ||
    /^how did (?:#|(?:the |these |those )?(?:last |previous )?checks|they) (?:do|go)$/u.test(request)
  )
    return 'status';
  if (
    /^(?:what (?:were|are) |show (?:me )?)?(?:the |their )?exit codes(?: for (?:#|(?:all |the |these |both )?checks))?$/u.test(
      request
    ) ||
    /^what (?:was|is) the exit code (?:of|for) each (?:check|command)$/u.test(request)
  )
    return 'exit';
}

// Either the verb or the object comes first. No modifiers or second clause
// may follow the pair. An ordinary "run" is not a request to replay.
function chineseRepeat(text: string) {
  const verb = /(?:再)?(?:复验|重跑|重新(?:运行|执行|验证|检查|跑)|再跑)(?:一下|一次|一遍)?/u.exec(text);
  if (!verb || (verb.index && verb.index + verb[0].length !== text.length)) return false;
  const subject = verb.index
    ? text.slice(0, verb.index).replace(/^(?:把|将)/u, '')
    : text.slice(verb[0].length);
  return /^(?:刚才的?|上次的?|上一轮的?)?(?:(?:这些|全部|所有)(?:检查|命令)(?:全都|都|全部)?|(?:检查|命令)?(?:全都|都|全部))$/u.test(
    subject
  );
}

function chineseAction(text: string) {
  const request = text.replace(/ /gu, '').replace(/^(?:请|麻烦)?(?:帮我)?(?:直接)?/u, '');
  const repair =
    /^(?:接着|继续)?(?:修复|修好|解决)(?:所有|全部)?(?:失败项|(?:失败|没通过|未通过)的检查)/u.exec(request) ??
    /^(?:接着|继续)(?:修复|修正|修好|修)/u.exec(request) ??
    /^(?:把|将)(?:所有|全部)?(?:失败项|(?:失败|没通过|未通过)的(?:检查)?)(?:全部|都)?(?:修复|修好|解决)/u.exec(
      request
    );
  if (!repair) return chineseRepeat(request) ? 'rerun' : undefined;
  const tail = request.slice(repair[0].length);
  if (!tail || chineseRepeat(tail.replace(/^,?(?:并且?|然后|之后|后)?/u, ''))) return 'repair';
}

function englishAction(text: string) {
  const request = text.replace(/^please /u, '');
  const repair =
    /^(?:continue|resume) (?:fixing(?: them)?|(?:the )?repairs?)\b/u.exec(request) ??
    /^(?:fix|repair|resolve) (?:all )?(?:the |these )?(?:failures|(?:failed|failing) checks)\b/u.exec(
      request
    );
  if (repair?.[0] === request) return 'repair';
  const repeat = repair
    ? request.slice(repair[0].length).replace(/^(?:,? and(?: then)?|, then|,) /u, '')
    : request;
  if (repeat.startsWith('run ') && !repeat.endsWith(' again')) return;
  if (
    /^(?:rerun|re-run|recheck|run) (?:all|them all|all (?:of )?(?:the )?(?:checks|commands|them)|those checks)(?: again)?$/u.test(
      repeat
    )
  )
    return repair ? 'repair' : 'rerun';
}

/** Only direct follow-ups about a prior group. A match never supplies a
 * command or grants permission to execute one. Resolve the records separately. */
export function checkGroupIntent(input: string): GroupIntent | undefined {
  if (typeof input !== 'string' || input.length > 240 || /[\r\n\u2028\u2029]/u.test(input)) return;
  const text = input
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[ \t]+/gu, ' ')
    .replace(/[。.!]+$/u, '')
    .trimEnd();
  if (!text || /[@#]/u.test(text)) return;
  const question = questionSubject(text.replace(/[?]+$/u, '').trimEnd());
  const answer = chineseQuestion(question, text.endsWith('?')) ?? englishQuestion(question);
  if (answer || text.includes('?')) return answer;
  return chineseAction(text) ?? englishAction(text);
}
