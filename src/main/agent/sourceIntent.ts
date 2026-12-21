import path from 'node:path';
import { tokenizeOutputLiterals } from './outputContentIntent';

export interface SourceObligations {
  implementation: boolean;
  tests: boolean;
  preserveTests?: boolean;
  targets: string[];
  expected: { path?: string; kind: 'replace' | 'return'; before?: string; after: string }[];
}

const extensions =
  '[cm]?[jt]sx?|vue|svelte|astro|py|rb|rs|go|swift|cs|java|kts?|php|c|cpp|cc|cxx|h|hpp|m|mm|sh|bash|zsh|ps1|sql|graphql|proto';
const source = new RegExp('\\.(?:' + extensions + ')$', 'iu');
const fileToken = new RegExp(
  '\\0(\\d+)\\0|(?<![\\w+./\\\\-])(?:[a-z]:)?[\\w+./\\\\-]{1,1024}\\.(?:' + extensions + ')(?![\\w./\\\\-])',
  'giu'
);
const explanation =
  /如何|怎么|是否|为什么|怎样|例如|比如|假如|如果|举例|只读|解释|(?:仅|只)(?:需)?(?:分析|说明|检查|查看)|告诉|发给|发送|转发|文案|写一篇|[?？]|\b(?:how|why|example|if|unless|explain|read[- ]only|should I|tell|send|describe)\b/iu;
const negative = /不要|不必|不用|禁止|别再|无需|不得|勿|避免|\b(?:no|not|don't|without|never|avoid)\b/iu;
const edit =
  /修改|改动|改写|改(?=源码|代码)|改成|改为|更改|变更|修复|修正|更新|调整|重构|替换|实现|创建|新增|添加|开发|编写|重写|(?:编|补)上|\b(?:implement|create|add|make|write|change|edit|modify|replace|update|correct|fix|refactor|rewrite)\b/iu;
const subject =
  /源码|源代码|代码|逻辑|函数|方法|返回值|模块|功能|接口|算法|缓存|组件|中间件|类库|异常处理|\b(?:api|code|implementation|logic|function|feature|method|class|module|component|endpoint|handler|middleware|return value)\b/iu;
const addTests =
  /(?:添加|增加|新增|编写|写|补充|补上|补齐|补全|补写|补|追加|创建)(?:了|一下|几个|一[组个套条些]|对应的?|相关的?|新的?|[0-9一二三四五六七八九]+[个条组]?)?\s*(?:单元|自动化|集成|回归|边界|端到端)?(?:测试(?!报告|计划|文档|环境|脚本路径|数据|账号|账户|说明)|用例|单测)|\b(?:add|write|implement|include|create|extend|cover [^,]{1,50} with)\s+(?:(?:a|new|more|the|some|unit|integration|regression|automated|end.to.end|additional|\d+)\s+)*(?:tests?|test cases?|specs?)\b(?! (?:report|plan|environment|data|account|description|script)\b)/iu;
const quote = '\\0\\d+\\0';
const atom = '(?:' + quote + '|-?\\d+(?:\\.\\d+)?|true|false|null)';
const returnValue = new RegExp(
  '(?:返回值?|return(?: value)?\\b)[^，。;；]{0,76}?(?:(?:从|由|from\\s+)\\s*(' +
    atom +
    ')\\s*)?(?:改为|改成|变为|设为|等于|为|是|to\\b|of\\b|\\s)\\s*(' +
    atom +
    ')(?=\\s*(?:[，。,.!;；]|并|然后|再|and\\b|then\\b|$))',
  'iu'
);
const replacement = new RegExp(
  '(?:replace\\s+)?(' + quote + ')\\s*(?:替换为|替换成|改成|改为|换成|with\\b|to\\b)\\s*(' + quote + ')',
  'giu'
);

export function sourceFile(name: string) {
  return source.test(name) && !/\.d\.[cm]?ts$/iu.test(name);
}

export function suitePath(name: string) {
  const words = name.replace(/([a-z0-9])([A-Z])/gu, '$1-$2');
  return /(?:^|[\\/._-])(?:__tests__|tests?|specs?|e2e)(?:[\\/._-]|$)/iu.test(words);
}

/** Extract only explicit coding obligations. Quoted code and instructional examples
 * cannot introduce new work. Never use paths from the prompt to open files. */
export function sourceObligations(
  prompt: string,
  workspace: string,
  cwd: string
): SourceObligations | undefined {
  const { masked, quotes } = tokenizeOutputLiterals(prompt);
  // Keep property commas in simple object/array literals out of the clause splitter.
  const sentences = masked.replace(/\{[^{}\n]{0,240}\}|\[[^\[\]\n]{0,240}\]/gu, (raw) => {
    const object = raw.replace(/\0(\d+)\0/gu, (_, index: string) => quotes[Number(index)]);
    return '\0' + (quotes.push('\x60' + object + '\x60') - 1) + '\0';
  });
  const value = (token: string) =>
    token.startsWith('\0') ? quotes[Number(token.slice(1, -1))].slice(1, -1) : token;
  function literal(token: string) {
    const text = value(token);
    if (
      !token.startsWith('\0') ||
      (quotes[Number(token.slice(1, -1))].startsWith('\x60') &&
        /^(?:-?\d+(?:\.\d+)?|true|false|null|\{.*\}|\[.*\])$/u.test(text))
    )
      return text;
    return JSON.stringify(text);
  }
  const plan: SourceObligations = { implementation: false, tests: false, targets: [], expected: [] };
  for (const sentence of sentences.split(/[。；;！!\n]|\.(?=\s|$)/u)) {
    if (explanation.test(sentence)) continue;
    let scope: string[] = [];
    for (const clause of sentence.split(
      /[，,]|(?:并(?:且)?|然后|再|以及|和|同时|(?:\band\b|\bthen\b)\s+)(?=\s*(?:添加|增加|补|新增|编写|运行|执行|把|将|在|修改|替换|replace\b|change\b|add\b|write\b|include\b|run\b))/iu
    )) {
      if (negative.test(clause)) continue;
      if (
        /(?:保留|保持)\s*(?:原有|现有|已有|原来|之前|旧)的?\s*(?:单元)?(?:测试|用例|单测)|\b(?:keep|preserve|retain) (?:the )?(?:original|current|old|existing) (?:unit )?tests?\b/iu.test(
          clause
        )
      )
        plan.preserveTests = true;
      const writesTests = addTests.test(clause);
      plan.tests ||= writesTests;
      const files = [...clause.replace(replacement, ' ').matchAll(fileToken)]
        .map((match) => value(match[0]))
        .filter(sourceFile);
      const sources = files.filter((name) => !suitePath(name));
      const pairs = [...clause.matchAll(replacement)];
      const returned = returnValue.exec(clause);
      if (!edit.test(clause) && !pairs.length && !(plan.implementation && returned)) continue;
      if (!sources.length && !subject.test(clause) && !(scope.length && pairs.length)) continue;
      if (writesTests || /(?:运行|执行|run\b|test\b).{0,36}(?:退出代码|exit code)/iu.test(clause)) continue;
      if (
        /(?:注释|文档|排版|格式化|报告|示例|说明)|\b(?:comment|documentation|docs?|report|formatting)\b/iu.test(
          clause
        )
      )
        continue;
      plan.implementation = true;
      if (sources.length) scope = [];
      for (const name of sources) {
        const file = path.resolve(cwd, name.replaceAll('\\', path.sep));
        const relative = path.relative(workspace, file);
        if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
        if (!plan.targets.includes(file)) plan.targets.push(file);
        scope.push(file);
      }
      for (const [, before, after] of returned ? [returned] : pairs) {
        const decode = returned ? literal : value;
        for (const file of scope.length ? scope : [undefined]) {
          plan.expected.push({
            path: file,
            kind: returned ? 'return' : 'replace',
            before: before && decode(before),
            after: decode(after)
          });
        }
      }
    }
  }
  return plan.tests || plan.implementation ? plan : undefined;
}
