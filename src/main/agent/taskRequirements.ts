import { assessDeliveries, deliveryRequirements } from './imIntent';
import type { ImDispatchRecord } from '../../shared/imDispatch';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  BrowserEffectRecord,
  FileOutputCheck,
  MemoryItem,
  TaskCheck,
  TaskRequirements
} from '../../shared/types';
import { prepareFileOutput } from './taskChecks';
import { captureOutputContent, maskContentLiterals } from './outputContentIntent';
import { assessOutputContent } from './outputContent';

// Mask quoted names before matching verbs so paths such as "docs/edit me.md"
// remain intact. Quoted prompts and fenced code are data, not instructions.
const quoted = /[\x60“"「『‘]([^\n\x60”"」』’]+)[\x60”"」』’]|(?<![\w])'([^'\n]+)'/gu;
const extensions = [
  'docx?|xlsx?|pptx?|pdf|csv|tsv|txt|mdx?|json[c5l]?|html?|png|jpe?g|webp|svg|gif|zip|xml|ya?ml',
  'm?[jt]sx?|c[jt]s|vue|svelte|s?css|less|pyi?|go|rs|swift|kt[s]?|java|scala|dart|rb|php|lua|sql',
  'c|cpp|cxx|cc|h|hpp|cs|m|mm|sh|bash|zsh|ps1|bat|cmd|toml|ini|conf|env|lock|mod|sum|gradle|proto'
].join('|');
const names =
  'Dockerfile|Makefile|Gemfile|Procfile|Jenkinsfile|LICENSE|README|\\.(?:env|gitignore|editorconfig|npmrc)';
const quotedFile = new RegExp('(?:\\.[a-z][\\w+-]{0,15}|(?:^|[/\\\\])(?:' + names + '))$', 'iu');
const filePattern = new RegExp(
  '(?:\\0(\\d+)\\0|(?<![\\p{L}\\p{N}_.~@+/\\\\-])(?:[a-z]:)?(?:[\\p{L}\\p{N}_./\\\\~@+-]+?\\.(?:' +
    extensions +
    ')|(?:[\\p{L}\\p{N}_./\\\\~@+-]+[/\\\\])?(?:' +
    names +
    ')))(?![a-z0-9_./\\\\-])',
  'giu'
);
const generate =
  /生成|创建|新建|新增|添加|补(?:充|写|上|齐)(?=\s*(?:单元|回归|集成|自动化)?(?:测试|单测|用例))|制作|交付|输出|导出|另存(?:为)?|保存(?:到|为)?|写(?:入|出)|(?<![\w./\\-])(?:create|generate|deliver|export|save(?: as)?|write|add|copy)(?![\w./\\-])/iu;
const edit =
  /修改|改动|改写|更改|变更|改为|改成|修复|修正|更新|编辑|调整|重构|替换|覆盖|追加|(?<![\w./\\-])(?:fix|edit|modify|update|patch|change|rewrite|refactor|overwrite|append)(?![\w./\\-])/iu;
const keep =
  /保持|保留|确保(?=[^，,]*?(?:原样|不变|不动))|(?<![\w./\\-])(?:keep|leave|preserve|preserving|without\s+(?:changing|modifying|overwriting))(?![\w./\\-])/iu;
const review =
  /检查|核验|验证|校验|核查|核对|复核|验收|(?<![\w./\\-])(?:inspect|check|verify|validate|review)(?![\w./\\-])/iu;
// Adjacent coordinated verbs share the following object. In "create a and check b"
// the intervening filename prevents the join, so b stays a read-only input.
const conjunction = /(?:\s*(?:并(?:且|再|同时)?|且|及|和)|\s+and(?:\s+then)?\b)\s*/u;
const jointReview = new RegExp(
  `(${generate.source}|${edit.source})${conjunction.source}(?:${review.source})`,
  'giu'
);
const onlyReview = /(?:(?:仅|只)(?:需)?|\bonly)\s*$/iu;
const sourceCue =
  /(?:输入(?:文件|路径|源)?|源(?:文件|路径))(?=[为是：:=\s])|\b(?:input|source) (?:files?|paths?)\b/iu;
const other =
  /然后用|并用|使用|读取|查看|打开|参照|参考|根据|基于|来自|运行|执行|上传|发送|发给|附加|内容[为是]|(?<![\w./\\-])(?:from|read|using|based on|against|run|execute|upload|send|attach|with (?:content|text))(?![\w./\\-])/iu;
const fileSuffix = new RegExp(
  '^[\\p{L}\\p{N}_.+-]{0,255}\\.(?:' + extensions + ')(?![a-z0-9_./\\\\-])',
  'iu'
);
const directives = new RegExp(
  [keep, generate, edit, review, other].map((pattern) => pattern.source).join('|'),
  'giu'
);
const negation = /(?:不(?:要|得|应|用|需要|必|能)?|无需|勿|禁止|别|不要再|do not|don't|never|without)\s*$/iu;
const explanatory =
  /如何|怎么|为什么|怎样|是否应该|只读|说明一下|(?:仅|只)(?:需)?(?:解释|分析|说明)|\b(?:how (?:do|can|to|should)|why|read[- ]only|explain|what (?:is|does|if)|should I)\b/iu;
const examples = /例如|比如|举例|示例[：:]|\b(?:for example|e\.g\.|example:)/iu;

function mentionedFiles(text: string, quotedPaths: string[], workspace: string, cwd: string) {
  const files: string[] = [];
  const separated = text.replace(/(\.[a-z][a-z0-9]{0,14}|\0\d+\0)\s*(?:以及|及|和|与|或)(?=\S)/giu, '$1 ');
  for (const match of separated.matchAll(filePattern)) {
    const name =
      match[1] === undefined
        ? match[0].replace(
            /^(?:一份|一个|两个|名为|结果到|的副本|原来的|目标文件|(?:到|为|文件)(?=[a-z0-9_.]))+/iu,
            ''
          )
        : quotedPaths[Number(match[1])];
    if (!name || (!path.isAbsolute(name) && /^(?:~|[a-z]:)[/\\]/i.test(name))) continue;
    const file = path.resolve(cwd, name.replaceAll('\\', path.sep));
    const relative = path.relative(workspace, file);
    if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
      files.push(file);
  }
  return files;
}

// In "keep a.ts, b.ts, in c.test.ts add a case", only the final
// prepositional phrase belongs to the test addition. A comma alone is
// never enough to relax a list of protected files.
function testDestination(before: string, action: string) {
  // An explicit target after the verb wins over "keep tests in old.js".
  if (/^(?:add|append|write)\b[^，,]{0,60}\b(?:in|to|into)\s+(?:\0\d+\0|[^\s，,]+\.\w+)/iu.test(action))
    return;
  if (
    !/^(?:新增|添加|追加|补充|补写|补上|补齐|add\b|append\b|write\b)[^，,]{0,40}(?:测试|单测|用例|\b(?:tests?|cases?)\b)/iu.test(
      action
    )
  )
    return;
  return /(?:^|[，,]|并且?|然后|再|\b(?:and|then|tests?|cases?)\b)\s*(?:在\s*([^，,]+?)\s*(?:中|里|内)|in\s+([^\s，,]+)(?:\s+and)?)\s*$/iu.exec(
    before
  );
}

function fileRequirements(prompt: string, workspace: string, cwd: string) {
  const quotedPaths: string[] = [];
  const text = prompt
    .replaceAll('\0', ' ')
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|(?:https?|file):\/\/[^\s，。；]+/giu, ' ')
    .replace(quoted, (_, value?: string, single?: string) => {
      const name = (value ?? single ?? '').trim();
      if (!quotedFile.test(name)) return ' ';
      return '\0' + (quotedPaths.push(name) - 1) + '\0';
    })
    .replace(/(?:发(?:送)?(?:一?[条句](?:话|消息)|消息)|转述|告诉他|告诉她)\s*[:：][^。！？；;!?\n]*/gu, ' ')
    .replace(/\n\s*(?:[-*+]|\d+[.)、])\s+/g, '、')
    .replace(/\n(?=\s*(?:\0\d+\0|[a-z0-9_./\\-]+\.[a-z0-9]+)\s*(?:\n|$))/giu, '、');
  const outputFiles = new Set<string>();
  const protectedFiles = new Set<string>();
  let minimumOutputs = 0;
  for (const sentence of text.split(/[。！？；;!?\n]|\.(?=\s|$)/u)) {
    const clause = sentence.split(examples, 1)[0].split(explanatory, 1)[0].replace(jointReview, '$1 ');
    if (/^\s*(?:能|可以|是否能)[^，,]*吗$/u.test(clause)) continue;
    const matches = [...clause.matchAll(directives)].filter(({ 0: verb, index }) => {
      // A review word can itself be part of a filename, e.g. "创建验收报告.md".
      if (!review.test(verb) || !fileSuffix.test(clause.slice(index + verb.length))) return true;
      return /(?:^|[，,]|并(?:且|再|同时)?|再|先|然后|请|只|仅)\s*$/u.test(clause.slice(0, index));
    });
    let readOnly = false;
    for (const [index, match] of matches.entries()) {
      const verb = match[0];
      const previous = matches[index - 1];
      const before = clause.slice(previous ? previous.index + previous[0].length : 0, match.index);
      if (/[，,]|(?:之后|然后|再)\s*$/u.test(before)) readOnly = false;
      if (review.test(verb) || verb === '查看') {
        readOnly ||= onlyReview.test(before);
        continue;
      }
      if (other.test(verb)) continue;
      const negative = negation.test(before);
      if (negative && !edit.test(verb)) continue;
      const span = clause.slice(match.index + verb.length, matches[index + 1]?.index);
      const preserve = negative || keep.test(verb) || verb === '确保';
      if (readOnly && !preserve) continue;
      const target = preserve ? protectedFiles : outputFiles;
      let phrase = preserve
        ? span.split(/原样|不变|不动|\b(?:unchanged|intact)\b/iu, 1)[0]
        : span.split(sourceCue, 1)[0];
      const next = matches[index + 1];
      if (preserve && next) {
        const destination = testDestination(span, clause.slice(next.index));
        if (destination) phrase = phrase.slice(0, destination.index);
      }
      // "Create a copy of source.csv as report.csv" only names one output.
      if (/^copy$/i.test(verb) || /^\s*(?:a\s+)?copy of\b/iu.test(phrase)) {
        phrase = phrase.split(/\s+(?:as|to)\s+/iu)[1] ?? '';
      }
      // "把 a.ts 改为从 b.ts 导入" and "在 a.ts 中新增..." identify
      // the destination before the verb and may name inputs after it.
      const subject = /(?:将|把|在)\s*([^，,]*)$/u.exec(before);
      const destination = !preserve && testDestination(before, clause.slice(match.index));
      const preposed = destination
        ? mentionedFiles(destination[1] ?? destination[2], quotedPaths, workspace, cwd)
        : subject && (edit.test(verb) || /新增|添加/u.test(verb))
          ? mentionedFiles(subject[1], quotedPaths, workspace, cwd)
          : [];
      const files = preposed.length ? preposed : mentionedFiles(phrase, quotedPaths, workspace, cwd);
      if (negative && files.length === 0)
        files.push(...mentionedFiles(before.split(/[，,]/).at(-1) ?? '', quotedPaths, workspace, cwd));
      if (preserve && /(?:\.[a-z0-9]+|\0\d+\0)\s*(?:中|里)的/iu.test(phrase)) continue;
      for (const file of files) target.add(file);
      if (!preserve && generate.test(verb)) minimumOutputs = Math.max(minimumOutputs, explicitCount(span));
    }
  }
  for (const file of protectedFiles) outputFiles.delete(file);
  return { outputFiles, protectedFiles, minimumOutputs };
}

function explicitCount(text: string): number {
  const n =
    /^\s*([2-9二两三四五六七八九])\s*(?:份|个|张)\s*(?:(?:不同的|独立的|可编辑的)\s*)?(?:文件|文档|报告|表格|图片)|^\s+(two|three|four|five|[2-9])\s+(?:separate\s+|editable\s+)?(?:files|documents|reports|spreadsheets|images)\b/i.exec(
      text
    );
  const token = n?.[1] ?? n?.[2]?.toLowerCase();
  if (!token) return 0;
  return (
    Number(token) ||
    (
      {
        二: 2,
        两: 2,
        三: 3,
        四: 4,
        五: 5,
        六: 6,
        七: 7,
        八: 8,
        九: 9,
        two: 2,
        three: 3,
        four: 4,
        five: 5
      } as Record<string, number>
    )[token] ||
    0
  );
}

async function currentDigest(file: string): Promise<string | null> {
  try {
    if (!(await stat(file)).isFile()) return null;
    const hash = createHash('sha256');
    for await (const item of createReadStream(file)) hash.update(item);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export async function captureTaskRequirements(
  text: string,
  workspace: string,
  cwd: string,
  memories?: MemoryItem[]
): Promise<TaskRequirements> {
  const instructions = maskContentLiterals(text);
  const { protectedFiles, outputFiles, minimumOutputs } = fileRequirements(instructions, workspace, cwd);
  const outputContent = captureOutputContent(text, workspace, cwd, [...outputFiles]).filter(
    (rule) => !protectedFiles.has(rule.path)
  );
  for (const rule of outputContent) outputFiles.add(rule.path);
  const deliveries = deliveryRequirements(instructions, memories);
  const actions = instructions.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/gu, ' ').replace(quoted, ' ');
  const effects: TaskRequirements['effects'] = [];
  for (const clause of actions.split(/[，。！？；;!?\n]/)) {
    if (
      /不要|不得|无需|不(?:点击|要|发送|提交|上传)|禁止|仅|只(?:填|检查|下载)|\b(?:no|not|without|only|don't)\b/i.test(
        clause
      )
    )
      continue;
    if (
      /(?:微信|企微|飞书|钉钉|wechat|wecom|lark|feishu|dingtalk)/iu.test(actions) &&
      /(?:发送|发给|发到|转发|发(?:一)?(?:条|句)(?:话|消息)|\bsend\b)/iu.test(clause) &&
      !/邮件|表单|申请|订单/.test(clause)
    )
      effects.push('message');
    else if (
      /(?:提交|发送)(?:该|此|这份|这张|上述|当前|网页|审批)*\s*(?:表单|审批|邮件|消息|申请|订单)|\b(?:submit|send)\s+(?:the\s+)?(?:form|request|message|email|order)\b/i.test(
        clause
      )
    )
      effects.push('submit');
    if (
      /(?:上传|附加)(?:该|此|当前|附件|文件|\s)*\s*(?:附件|文件)|\bupload\s+(?:the\s+)?(?:file|attachment)\b/i.test(
        clause
      )
    )
      effects.push('upload');
  }
  return {
    outputs: await Promise.all([...outputFiles].map((file) => prepareFileOutput(file))),
    ...(outputContent.length ? { outputContent } : {}),
    minimumOutputs,
    preserve: await Promise.all(
      [...protectedFiles].map(async (file) => ({ path: file, digest: await currentDigest(file) }))
    ),
    deliveries,
    effects: [...new Set(deliveries.length ? effects.filter((item) => item !== 'message') : effects)]
  };
}

export function hasTaskRequirements(contract: TaskRequirements): boolean {
  return Boolean(
    contract.outputs.length ||
    contract.outputContent?.length ||
    contract.minimumOutputs ||
    contract.preserve.length ||
    contract.effects.length ||
    contract.deliveries?.length
  );
}

// Resolve links by file identity. Some file systems do not expose inode numbers.
function fileIdentity(file: string): string {
  try {
    const info = statSync(file, { bigint: true });
    return info.ino !== 0n ? 'id:' + info.dev + '/' + info.ino : 'path:' + realpathSync.native(file);
  } catch {
    return 'path:' + path.resolve(file);
  }
}

export function protectOriginalFiles(
  requirements: TaskRequirements,
  destinations: Array<string | undefined>,
  recoveredFiles: readonly string[] = []
) {
  if (!requirements.preserve.length && !requirements.withdrawnOutputs?.length && !recoveredFiles.length)
    return;
  const recovered = new Set(recoveredFiles.map(fileIdentity));
  const protectedIds = new Set(requirements.preserve.map((item) => fileIdentity(item.path)));
  const retired = new Set(requirements.withdrawnOutputs?.map(fileIdentity));
  for (const destination of destinations) {
    if (!destination) continue;
    const target = fileIdentity(destination);
    if (recovered.has(target)) {
      throw new Error('该文件已按原修改计划恢复，本次续跑不会重复写入。请先核对文件内容。');
    }
    if (retired.has(target)) {
      throw new Error('用户已取消该交付路径，已拦截写入。请使用最新要求中的文件名。');
    }
    if (protectedIds.has(target)) {
      throw new Error('用户要求保留该原始文件，已阻止覆盖。请另存副本。');
    }
  }
}

export function attachRequiredOutputs(requirements: TaskRequirements, checks: TaskCheck[]) {
  for (const required of requirements.outputs) {
    const existing = checks.findIndex(
      (check): check is FileOutputCheck => check.type === 'file_output' && check.path === required.path
    );
    const declared = checks[existing];
    if (declared?.type === 'file_output') checks[existing] = { ...declared, baseline: required.baseline };
    else checks.push(required);
  }
}

/** Historical checks still verify previous writes, but only current deliveries count. */
function meetsOutputMinimum(requirements: TaskRequirements, verified: ReadonlySet<string>) {
  const excluded = new Set(requirements.preserve.map(({ path }) => fileIdentity(path)));
  for (const file of requirements.withdrawnOutputs ?? []) excluded.add(fileIdentity(file));
  const named = new Set(requirements.outputs.map(({ path }) => path));
  const namedIds = new Set<string>();
  const allIds = new Set<string>();
  for (const file of verified) {
    const identity = fileIdentity(file);
    if (excluded.has(identity)) continue;
    allIds.add(identity);
    if (named.has(file)) namedIds.add(identity);
  }
  // Unnamed files may fill only the part of the requested count without
  // explicit filenames. An extra log cannot make two hard links independent.
  return (
    allIds.size >= requirements.minimumOutputs &&
    namedIds.size >= Math.min(named.size, requirements.minimumOutputs)
  );
}

export async function assessTaskRequirements(
  requirements: TaskRequirements,
  checks: TaskCheck[],
  results: boolean[],
  receipts: BrowserEffectRecord[],
  workspace: string,
  messages: ImDispatchRecord[] = []
) {
  const verifiedOutputs = new Set(
    checks.flatMap((check, index) => (check.type === 'file_output' && results[index] ? [check.path] : []))
  );
  const label = (file: string) => path.relative(workspace, file);
  const tabCheck = receipts.find(
    (record) => record.kind === 'submit' && record.key === 'handed-off-tab' && record.receipt?.confirmed
  )?.receipt?.check;
  return [
    ...requirements.outputs.map((check) => ({
      label: '交付 ' + label(check.path),
      passed: verifiedOutputs.has(check.path)
    })),
    ...(requirements.minimumOutputs > 0
      ? [
          {
            label: '交付至少 ' + requirements.minimumOutputs + ' 份独立文件',
            passed: meetsOutputMinimum(requirements, verifiedOutputs)
          }
        ]
      : []),
    ...(await Promise.all(
      requirements.preserve.map(async ({ path: file, digest }) => ({
        label: '保留 ' + label(file) + ' 不变',
        passed: digest !== null && digest === (await currentDigest(file))
      }))
    )),
    ...(await assessOutputContent(requirements, workspace, verifiedOutputs)),
    ...assessDeliveries(requirements.deliveries ?? [], messages),
    ...requirements.effects.map((kind) =>
      kind === 'message'
        ? {
            label: '核对即时通讯发送记录',
            passed: messages.some((entry) => entry.verified)
          }
        : {
            label: kind === 'submit' ? '核对提交或发送结果' : '核对上传结果',
            ...(kind === 'submit' && tabCheck?.type === 'page_text'
              ? { pageReceipt: { origin: tabCheck.url, text: tabCheck.expected } }
              : {}),
            passed: receipts.some((receipt) => receipt.kind === kind && receipt.receipt?.confirmed)
          }
    )
  ];
}
