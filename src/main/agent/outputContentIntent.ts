import path from 'node:path';
import type { OutputContentRule } from '../../shared/types';

type Kind = OutputContentRule['kind'];
const literal =
  /\x60{3}[\s\S]*?(?:\x60{3}|$)|“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|\x60[^\x60\n]*\x60|"(?:\\.|[^"\\\n])*"|(?<!\w)'(?:\\.|[^'\\\n])*'/gu;
const token = /\0(\d+)\0/g;
const fileName = /(?:\.[a-z][\w+-]{0,15}|(?:^|[/\\])(?:README|Dockerfile|Makefile|LICENSE))$/iu;
const target =
  /\0(\d+)\0|(?<![\p{L}\p{N}_.~@+/\\-])(?:[a-z]:)?[\p{L}\p{N}_.~@+/\\-]*\.[a-z][\w+-]{0,15}(?![\w/\\-]|\.\w)|\b(?:README|Dockerfile|Makefile|LICENSE)\b/giu;

const ignore =
  /例如|比如|举例|示例[：:]|如何|怎么|是否|为什么|怎样|说明一下|解释|只读|假如|如果|(?:仅|只)(?:需)?(?:分析|说明|检查|查看|核查|核验)|转发|转告|告诉|发给|发送|发(?:一)?(?:条|句)(?:话|消息)?|(?:不要|禁止|无需|勿|别|不得|不能)(?:再)?\s*(?:把|将|在|创建|写入|修改|生成|更新)|\b(?:example(?!\.[a-z])|e\.g\.|how|why|what if|should I|read[- ]only|only (?:verify|check|inspect)|explain|forward|send|tell|(?:do not|don't|never) (?:write|create|update|save|generate))\b/iu;
const source =
  /(?:参考|参照|读取|查看|根据|基于|从|(?:输入|源)(?:文件|路径)?(?:为|是|[：:=])?|\b(?:read|from|using|(?:source|input)(?: files?)?))\s*$/iu;
const review = /(?:检查|核验|验证|核对|复核|\b(?:verify|review|check)(?:\s+the)?)\s*$/iu;
const jointReview =
  /(?:生成|创建|新增|更新|修改)\s*(?:并且?|且)\s*$|\b(?:generate|create|update|edit|write)\s+and\s+$/iu;
const exclude =
  /(?:(?:不(?:能|得|可|要|允许|应)?|禁止|避免)(?:包含|出现|含有|含|保留|写入)|去掉|移除|\b(?:without|exclude|excluding|remove|(?:not|don't|never)\s+(?:contain(?:ing)?|includ(?:e|ing)|write|keep)))$/iu;
const exact =
  /(?:(?:内容|正文|文本)(?:分别)?(?:(?:必须|应当|应|仅|只能|要求)?(?:是|为|等于|如下)|(?:改|修改|更改|设置|更新)(?:为|成)|必须完全等于)?|写入|写上|\b(?:exactly|(?:contents?|text)(?:\s+(?:must be|should be|is|are|to|of|as follows))?))$/iu;
const include =
  /(?:包含|含有|出现|追加|加入|添加|保留(?:原文|原有|原文中|原文中的|指定的?)?(?:字样|文字|内容|句子)?|\b(?:contain(?:s|ing)?|include(?:s|ing)?|keep|preserve|append|with))$/iu;
const writeTo = /^(?:(?:请|帮我|麻烦)\s*)*(?:将|把|(?:please\s+)?(?:write|save|append)(?: exactly)?)\s*$/iu;
const writeIn = /^(?:(?:请|帮我|麻烦)\s*)*(?:在|向|往)\s*/u;
const coordinated = /^(?:(?:、|和|及|与|,|，|以及|\band\b)\s*)+$/iu;
const uncertainCorrection =
  /[?？]|(?:吗|呢|么|是否可行|有何影响)\s*(?:[。！；;!]|$)|假如|假设|如果|倘若|要是|前提是|只有[^。]*才|除非|(?:^|[，,])\s*若|(?:不要|无需|不得|禁止|不允许|别|勿)(?:再|实际|真的)?(?:执行|修改|更改|更新|写入)|\b(?:if|unless|assuming|suppose|provided that)\b/iu;

// A caller may use an exact replacement to reopen a completed output. Restrict that
// case to a direct instruction, never a description of what the file currently says.
function correction(before: string, after: string) {
  if (
    after &&
    !/^(?:[，,]\s*(?!\s|或|还是|也许|or\b)|(?:并且?|然后|再)(?:创建|生成|新建|修改|更新)|and\s+(?:create|update)\b)/iu.test(
      after
    )
  )
    return false;
  const cue = before
    .trim()
    .replace(/^[，,]?\s*(?:请|帮我|麻烦|直接|再|然后|另外|并且?|please\s+|then\s+|and\s+)*/iu, '')
    .replace(/\s*[:：=]$/u, '')
    .replace(target, '\x01')
    .trim();
  return (
    /^(?:将|把)?\s*(?:文件)?\s*(?:\x01\s*(?:文件)?(?:中|里|内)?的?\s*)?(?:内容|正文|文本)\s*(?:改|换|修改|更改|调整|改写|设置|更新|修正|更正|替换|重写)(?:为|成)$/u.test(
      cue
    ) ||
    /^(?:修改|更正|更新|重写|创建|生成|新建)\s*\x01\s*[，,]?\s*的?(?:内容|正文|文本)(?:为|是)$/u.test(cue) ||
    /^(?:change|set|replace|correct|update)\s+(?:the\s+)?(?:(?:contents?|text)(?:\s+of\s+\x01)?|\x01(?:'s)?\s+(?:contents?|text))\s+(?:to|with)(?:\s+exactly)?$/iu.test(
      cue
    )
  );
}

function unquote(raw: string) {
  if (!raw.startsWith('\x60\x60\x60')) return raw.slice(1, -1);
  if (!raw.endsWith('\x60\x60\x60') || raw.length < 6) return '';
  // Drop the Markdown language header and one structural newline, preserving user whitespace.
  return raw
    .slice(3, -3)
    .replace(/^[\w+-]*[ \t]*\r?\n/, '')
    .replace(/\r?\n$/, '');
}

function classify(before: string, after: string, text: string, previous?: Clause): Kind | undefined {
  const cue = before.trim().replace(/\s*[:：=]$/u, '');
  if (previous && (previous.kind !== 'exact' || previous.paired) && coordinated.test(cue)) {
    if (
      fileName.test(text) &&
      /^(?:[，,]?\s*(?:内容|必须|应当|应|包含|不得|\b(?:containing|including|with|must)\b))/iu.test(after)
    )
      return;
    return previous.kind;
  }
  if (fileName.test(text) && /(?:移除|去掉|\bremove)$/iu.test(cue)) return;
  if (exclude.test(cue)) return 'excludes';
  if (
    /^(?:写入|保存到|保存为|追加到|\b(?:to|into)\b)/iu.test(after) &&
    /(?:把|将|\b(?:write|save|append))$/iu.test(cue)
  )
    return /追加|append/i.test(cue + after.slice(0, 2)) ? 'includes' : 'exact';
  if (fileName.test(text)) {
    if (/\b(?:contents?|text)\s+of$/iu.test(cue)) return;
    // “保留 X.md 原样” and “写入 X.md” name files rather than required text.
    if (/(?:保留|\bkeep|\bpreserve|添加|\bwith)$/iu.test(cue)) return;
    if (/写入$/u.test(cue) && !/(?:中|里|内|内容|正文)\s*写入$/u.test(cue)) return;
  }
  if (/(?:仅包含|只包含)$/u.test(cue)) return 'exact';
  if (include.test(cue)) return 'includes';
  if (exact.test(cue)) return 'exact';
}

interface Clause {
  before: string;
  correction: boolean;
  destination?: string;
  paired: boolean;
  kind: Kind;
  text: string;
}

// Parse the surrounding sentence only. Words, filenames and punctuation inside a
// required value must never become new operations, including when invoked by fileRequirements.
export function tokenizeOutputLiterals(prompt: string) {
  const quotes: string[] = [];
  const masked = prompt
    .replaceAll('\0', ' ')
    .replace(literal, (raw) => '\0' + (quotes.push(raw) - 1) + '\0')
    .replaceAll('\x01', ' ');
  return { quotes, masked };
}

function scan(prompt: string) {
  const { quotes, masked } = tokenizeOutputLiterals(prompt);
  const content = new Set<number>();
  const sentences: Clause[][] = [];
  const joined = masked.replace(/([:：])\s*\n\s*(?=\0)/gu, '$1');
  for (const sentence of joined.split(/[。！；;!\n]|(?<=[?？])|\.(?=\s|$)/u)) {
    const clauses: Clause[] = [];
    let start = 0;
    const ignoredAt = /[?？]$|(?:是|指)什么(?:意思)?\s*$/u.test(sentence) ? 0 : sentence.search(ignore);
    for (const match of sentence.matchAll(token)) {
      const index = Number(match[1]);
      const text = unquote(quotes[index]);
      const before = sentence.slice(start, match.index);
      const end = match.index + match[0].length;
      const after = sentence.slice(end).trimStart();
      const previous = clauses.at(-1);
      const change = correction(before, after);
      const kind = change ? 'exact' : classify(before, after, text, previous);
      if (!kind) continue;
      content.add(index);
      start = end;
      if (!text || (ignoredAt >= 0 && ignoredAt < match.index)) continue;
      const destination = /^(?:写入|保存到|保存为|追加到|(?:to|into)\s+(?:the\s+)?(?:file\s+)?)/iu.exec(
        after
      );
      const paired = /分别/u.test(before) || (previous?.paired === true && coordinated.test(before.trim()));
      clauses.push({
        before,
        correction: change,
        paired,
        destination:
          destination && /(?:将|把|\b(?:write|save|append)(?: exactly)?)\s*$/iu.test(before)
            ? after.slice(destination[0].length).trimStart()
            : undefined,
        kind,
        text
      });
    }
    if (clauses.length) sentences.push(clauses);
  }
  return { quotes, masked, content, sentences };
}

export function maskContentLiterals(prompt: string): string {
  const { quotes, masked, content } = scan(prompt);
  return masked.replace(token, (_, index: string) =>
    content.has(Number(index)) ? ' ' : quotes[Number(index)]
  );
}

export function captureOutputContent(
  prompt: string,
  workspace: string,
  cwd: string,
  outputPaths: readonly string[],
  existing?: ReadonlySet<string>
): OutputContentRule[] {
  const { sentences, quotes, masked } = scan(prompt);
  const uncertain = existing?.size && uncertainCorrection.test(masked);
  const rules: OutputContentRule[] = [];
  const outputs = new Set(outputPaths);
  const seen = new Set<string>();

  function resolveName(match: RegExpExecArray, context: string, direct: boolean) {
    const raw = match[1] ? unquote(quotes[Number(match[1])]) : match[0];
    let name = raw.replaceAll('\\', path.sep);
    if (!direct && !match[1] && !outputs.has(path.resolve(cwd, name))) {
      name = name.replace(
        /^(?:请|帮我|再|然后|并|生成|新建|创建|保存|更新|修改|写入|在|向|将|把|名为|一个|一份)+/u,
        ''
      );
    }
    const prefix = context.slice(0, match.index);
    if (!fileName.test(name) || source.test(prefix)) return;
    if (review.test(prefix) && !jointReview.test(prefix.replace(review, ''))) return;
    if (!path.isAbsolute(name) && /^(?:~|[a-z]:)[/\\]/i.test(name)) return;
    const file = path.resolve(cwd, name);
    if (!direct && !outputs.has(file)) return;
    const relative = path.relative(workspace, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      return;
    return file;
  }

  for (const clauses of sentences) {
    let active: readonly string[] = outputs.size === 1 ? outputPaths : [];
    let pairs: (string | undefined)[] = [];
    for (const { before, destination, paired, kind, text, correction } of clauses) {
      // Keep quoted paths intact, even when the name itself contains an action word.
      const prefix = /(?:写入|追加)\s*[:：]?\s*$/u.test(before) ? writeIn.exec(before.trimStart()) : null;
      const context =
        destination ??
        before
          .trimStart()
          .slice(prefix?.[0].length ?? 0)
          .replace(/(\.[a-z][\w+-]{0,15})(?:和|及|与|以及)(?=\S)/giu, '$1 ');
      const names = [...context.matchAll(target)];
      // A nearby action is insufficient to promote a reference to an output. Only
      // a direct write with an explicit destination can recover a missing target.
      const direct =
        names[0]?.index === 0 &&
        (destination !== undefined
          ? writeTo.test(before.trim())
          : prefix !== null &&
            names.length === 1 &&
            /^\s*(?:文件)?(?:里|内|中)?\s*(?:写入|追加)\s*[:：]?\s*$/u.test(
              context.slice(names[0][0].length)
            ));
      if (paired) {
        if (names.length) pairs = names.map((match) => resolveName(match, context, direct));
        const next = pairs.shift();
        active = next ? [next] : [];
      } else if (names.length || destination !== undefined) {
        const all = /均|都|各自|\b(?:both|each)\b/iu.test(before);
        const targets = destination !== undefined ? names.slice(0, 1) : all ? names : names.slice(-1);
        active = targets.flatMap((match) => resolveName(match, context, direct) ?? []);
      }
      for (const file of active) {
        if (kind === 'exact' && existing?.has(file) && (uncertain || (!correction && !direct))) continue;
        const key = [file, kind, text].join('\0');
        if (seen.has(key)) continue;
        seen.add(key);
        rules.push({ path: file, kind, text });
      }
    }
  }
  return rules;
}
