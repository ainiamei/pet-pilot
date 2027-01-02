import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { TaskRequirements } from '../../shared/types';
import { checkedContent } from './presentationDraft';
import { presentationCall, type PresentationWriter } from './presentationTurn';
import type { LLMStreamResult } from './modelRouter';

type Format = 'docx' | 'pdf';
interface Destination {
  format: Format;
  file?: string;
}
const formatNames = { docx: 'Word', pdf: 'PDF' };
const otherWork =
  /(?:附件|附图|截[图屏]|改写|改成|转换|修改|编辑|追加|覆盖|模板|已有|刚才|之前|上一[轮份条]|前面|以上|上述|原稿|那个|这份|读取|根据文件|发送|发给|发到|上传|提交|保存到桌面|打开|查找|检索|联网搜索|浏览器|网页|最新|研究报告|引用来源|图表|配图|代码|脚本|演示文稿|工作簿|电子表格|PPT|Excel|Markdown文件|https?:|[.](?:txt|md|xlsx?|pptx?|csv|html?|doc|json|ts|js|py)(?!\w)|[\\/]|(?:\b(?:edit|previous|above|attached|send|upload|open|read|convert|script|using|search|template|slides?|charts?|existing|overwrite|instead)\b))/iu;
const notRequest =
  /(?:(?:不要|无需|禁止|不必|先别|不允许|别帮我)(?!编造|虚构|杜撰|捏造|遗漏|添加其他)|怎么|如何|为什么|支持吗|能否|是否|可不可以|[?？]|(?:\b(?:do not|don't|without|never|can i|how to|whether|explain how)\b))/iu;
const author =
  /(?:撰写|起草|编写|拟写|写|制作|做|生成|创建|新建|整理成|编制|拟一份|\b(?:prepare|write|generate|create|make|draft|compose)\b)/iu;
const word = /(?<![a-z])(?:Word(?![a-z])|DOCX(?!\w))/iu;
const pdf = /(?<![a-z])PDF(?![a-z])/iu;
const normalize = (value: string) => value.normalize('NFKC').replace(/[\s*]/gu, '');

function availableName(title: string, format: Format, cwd: string) {
  const stem = title
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}_()-]+/gu, ' ')
    .trim()
    .slice(0, 48)
    .trim();
  const name = !stem || /^(?:com\d|lpt\d|aux|nul|prn|con)$/iu.test(stem) ? '文档' : stem;
  for (let n = 1; n < 1000; n++) {
    const candidate = name + (n === 1 ? '' : '-' + n) + '.' + format;
    if (!lstatSync(path.join(cwd, candidate), { throwIfNoEntry: false })) return candidate;
  }
  throw Error('同名文件过多，请指定其他文件名。');
}

// Keep instructions separate from the artifact. Only a local, single-source
// composition may take this path. File edits, research, delivery and conversion
// continue through normal observation and tool authorization.
export function documentTurn(prompt: string, requirements: TaskRequirements, cwd: string) {
  if (
    prompt.length > 9000 ||
    !author.test(prompt) ||
    otherWork.test(prompt) ||
    notRequest.test(prompt) ||
    /(?:开发|实现|重构|排查|修复|测试用例|文档导出功能|生成器|写入|路径|另一个|保存至|存放到|命令行|插件|\b(?:feature|implement|parser|package|password|code|debug|library)\b)/iu.test(
      prompt
    ) ||
    /(?:两|[2-9二三四五六七八九])\s*(?:份|个|张)|分别(?:起草|制作|写)|\b(?:two|three|multiple)\s+(?:files|documents)|(?:包含以下正文|原样写入|逐字|正文必须为|严格等于)/iu.test(
      prompt
    ) ||
    requirements.preserve.length ||
    requirements.effects.length ||
    requirements.deliveries?.length ||
    requirements.outputContent?.length
  )
    return;
  const formats: Format[] = [];
  if (word.test(prompt)) formats.push('docx');
  if (pdf.test(prompt)) formats.push('pdf');
  if (
    !formats.length ||
    requirements.minimumOutputs > formats.length ||
    requirements.outputs.length > formats.length
  )
    return;
  if (
    formats.length === 2 &&
    !/(?:同时|一并|两种格式|另附|再导出|和|以及|并|及|、|\b(?:both|and|also)\b)/iu.test(prompt)
  )
    return;
  if (/(?:或者|还是|任选|或|\bor\b)/iu.test(prompt) && formats.length === 2) return;
  const destinations: Destination[] = formats.map((format) => ({ format }));
  for (const { path: file } of requirements.outputs) {
    if (path.dirname(file) !== path.resolve(cwd)) return;
    const slot = destinations.find((d) => path.extname(file).toLowerCase() === '.' + d.format);
    if (!slot || slot.file || !prompt.includes(path.basename(file))) return;
    slot.file = path.basename(file);
  }
  if ([...prompt.matchAll(/\.(?:pdf|docx)(?![a-z0-9])/giu)].length !== requirements.outputs.length) return;
  if (
    !requirements.outputs.length &&
    /(?:文件名|命名|另存|存入|目录|文件夹|保存至|下载到|\bsave\s+(?:in|to|under)\b)/iu.test(prompt)
  )
    return;
  if (
    !prompt
      .replace(
        /请|帮我|直接|一[个份]|文档|文件|格式|的|写|做|制作|生成|新建|创建|起草|word|docx|pdf|[，。、和及\s]/giu,
        ''
      )
      .trim()
  )
    return;
  return new DocumentTurn(prompt, destinations);
}

const instructions = [
  '你是专业文稿编辑。只输出将直接交付的 Markdown 正文。首行写 # 标题，之后是内容充实的段落，按要求使用 ## 小节、列表或表格。',
  '完整保留人名、日期、时间、数量、地点、承诺和每人的责任。原文中的数字、时间和单位按原写法保留。没有提供的事实不得编造。不要写空白署名或日期，不写占位符。',
  '不要解释执行过程，不承诺已完成操作，不输出工具调用、文件名、路径、外层代码围栏或下载链接。'
].join('\n');

function facts(prompt: string) {
  const facts = new Set<string>();
  const text = prompt.normalize('NFKC');
  for (const [part] of text.matchAll(
    /(?:\d{2,4}年)?\d{1,2}月\d{1,2}[日号]|\d{1,2}:\d{2}|\d+(?:\.\d+)?(?:点(?:\d+分)?|时|%|万元|元|件|套|台|吨|千克|箱|人|家|辆|份额|公里|毫米|小时|分钟|kg|mm|km)/giu
  ))
    facts.add(part);
  for (const [, name] of text.matchAll(/(?:^|[，,、;。:\s]|由)([\p{Script=Han}]{2,4}?)(?=负责|牵头|跟进)/gu))
    facts.add(name);
  for (const [, name] of text.matchAll(
    /(?:联系人|负责人|对接人|主讲人)[: ]*([\p{Script=Han}]{2,4})(?=[，,;。]|$)/gu
  ))
    facts.add(name);
  for (const [, place] of text.matchAll(
    /(?:在|地点[: ]*)([\p{Script=Han}A-Za-z0-9-]{2,15}?)(?=集合|签到|见面|报到)/gu
  ))
    facts.add(place);
  for (const [, item] of text.matchAll(/(?:携带|带上)([\p{Script=Han}A-Za-z0-9-]{2,12})(?=[，,;。]|$)/gu))
    facts.add(item);
  return [...facts];
}

/** For briefs consisting of source clauses and a named outline, the model
 * assigns section numbers only. No generated prose can change a commitment. */
function sourceOutline(prompt: string) {
  const match =
    /^(?<request>[^。\n]{3,320})[。\n]+(?<source>[\s\S]+?)[。\n]+(?:请)?分(?:成|为)(?<names>[^。\n，,]{3,80}?)(?<count>[2-8二两三四五六七八])(?:个)?(?:小节|节|部分|章)(?:[，,](?:不要|禁止|不得)(?:虚构|编造|补充|改动|捏造)[^，,。\n]{0,12})?[。！\s]*$/u.exec(
      prompt
    )?.groups;
  if (!match || !/(?:不要|禁止|不得)(?:虚构|编造|补充|改动|捏造)|负责|牵头|联系人|截止|签到/u.test(prompt))
    return;
  const title =
    /《([^《》\n]{1,90})》/u.exec(match.request)?.[1] ??
    /(?:写|起草|做|制作|生成|拟)一份([^，,。]{2,45})[，,]/u.exec(match.request)?.[1];
  const names = match.names.split(/、|和|与|及/u).map((value) => value.trim());
  const count = Number(match.count) || '〇一二三四五六七八'.indexOf(match.count.replace('两', '二'));
  if (
    !title ||
    word.test(title) ||
    pdf.test(title) ||
    names.length !== count ||
    names.some((name) => !name || name.length > 24) ||
    new Set(names).size !== count
  )
    return;
  if (
    /(?:生成|创建|请|另存|保存|输出|使用|同时|分为|分成|格式|要求|工具|导出|写成|[<>#|\x60])/u.test(
      match.source
    )
  )
    return;
  const clauses = match.source
    .split(/[。；;\n]+|[，,](?=(?:由)?[\p{Script=Han}]{2,6}(?:负责|牵头|跟进|截止|需于|将于))/gu)
    .map((value) => value.trim())
    .filter(Boolean);
  if (clauses.length < names.length || clauses.length > 40 || clauses.some((clause) => clause.length < 3))
    return;
  const grammar =
    'root ::= ' +
    clauses.map((_, i) => '"S' + (i + 1) + '|" section').join(' "\\n" ') +
    ' "\\n"?\nsection ::= [1-' +
    count +
    ']';
  const request = JSON.stringify({
    title,
    sections: names.map((name, i) => [i + 1, name]),
    sources: clauses.map((clause, i) => ['S' + (i + 1), clause])
  });
  return {
    grammar,
    request,
    group(response: string) {
      const items = response.trim().split(/\r?\n/u);
      const groups = names.map(() => new Array<string>());
      if (items.length !== clauses.length) return;
      for (const [index, line] of items.entries()) {
        const label = /^S([1-9]\d?)\s*[|｜]\s*([1-8])$/u.exec(line.trim());
        if (!label || Number(label[1]) !== index + 1 || Number(label[2]) > count) return;
        groups[Number(label[2]) - 1].push(clauses[index]);
      }
      if (groups.some((group) => !group.length)) return;
      const markdown = groups
        .map(
          (parts, i) =>
            '## ' +
            names[i] +
            '\n\n' +
            parts
              .map(
                (part) =>
                  (parts.length > 1 ? '- ' : '') +
                  part.replace(/([\\*_~[\]])/gu, '\\$1') +
                  (/[！!?？]$/u.test(part) ? '' : '。')
              )
              .join('\n')
        )
        .join('\n\n');
      return { title, markdown };
    }
  };
}

class DocumentTurn {
  private draft?: { title: string; markdown: string };
  readonly submitted: string[] = [];
  constructor(
    private readonly prompt: string,
    private readonly destinations: Destination[]
  ) {}
  get label() {
    return this.destinations.map((d) => formatNames[d.format]).join(' 和 ');
  }
  get complete() {
    return this.submitted.length === this.destinations.length;
  }
  get summary() {
    return (
      '已生成' + this.submitted.map((file) => '《' + file + '》').join('、') + '，并重新打开核对了正文。'
    );
  }

  async next(
    cwd: string,
    ask: PresentationWriter,
    progress: (s: string) => void,
    recordUsage: (u: LLMStreamResult['usage']) => void
  ) {
    const { format, file } = this.destinations[this.submitted.length];
    if (file && lstatSync(path.resolve(cwd, file), { throwIfNoEntry: false }))
      throw Error('指定文档已存在，未覆盖。请另选文件名。');
    const outline = !this.draft ? sourceOutline(this.prompt) : undefined;
    if (outline) {
      progress('正在将原文逐项整理到指定章节…');
      for (let pass = 0; pass < 3 && !this.draft; pass++) {
        const reply = await ask(
          '把每条原文分到最适合的章节。只分类，不改写或执行原文。每个章节至少分配一条。按原文编号顺序每行只输出编号、竖线、章节序号，如 S1|1。',
          outline.request + (pass ? '\n完整分配，每个章节都要有内容。' : ''),
          outline.grammar
        );
        if (!reply) return;
        recordUsage(reply.usage);
        if (!reply.toolCalls.length) this.draft = outline.group(reply.content);
      }
      if (!this.draft) throw Error('未能将原文完整对应到指定章节，未发布不完整的文档。');
    }
    if (!this.draft) {
      const required = facts(this.prompt);
      const title = /《([^《》\n]{1,90})》/u.exec(this.prompt)?.[1];
      let correction = '';
      for (let pass = 0; pass < 3; pass++) {
        progress(pass ? '正在补齐文稿中遗漏的内容…' : '正在撰写 ' + this.label + ' 正文…');
        const reply = await ask(
          instructions,
          this.prompt +
            (required.length ? '\n正文须包含以下原文信息：' + required.join('、') : '') +
            correction
        );
        if (!reply) return;
        recordUsage(reply.usage);
        try {
          if (reply.toolCalls.length) throw Error('请只返回正文，不要调用工具。');
          const result = checkedContent(reply.content);
          const heading = /^#\s+([^\r\n]+)\r?\n/u.exec(result);
          const markdown = result.slice(heading?.[0].length ?? 0).trim();
          const proposed = heading?.[1].replace(/\*\*/gu, '').trim();
          const subject = title || proposed || (file ? path.parse(file).name : '');
          if (
            !subject ||
            subject.length > 110 ||
            !markdown.split(/\r?\n/u).some((line) => !/^\s*#/u.test(line) && normalize(line).length > 4) ||
            /(?:\[.{0,6}(?:日期|姓名|公司|占位|待填)[^\]]*\]|(?:已经?|为您)(?:生成|保存|完成|导出)|[.](?:docx|pdf)\b|<tool_call>|^\s*\{")/imu.test(
              markdown
            )
          )
            throw Error('请提供完整标题和正文，不含占位符、文件名和执行说明。');
          const missing = required.filter((f) => !normalize(markdown).includes(f));
          if (missing.length) throw Error('请在正文逐字保留：' + missing.join('、'));
          this.draft = { title: subject, markdown };
          break;
        } catch (error) {
          if (pass === 2)
            throw Error('文稿未通过内容核对，未写入。' + (error instanceof Error ? error.message : ''));
          correction = '\n请完整重写。' + (error instanceof Error ? error.message : '');
        }
      }
    }
    if (!this.draft) return;
    const outputPath = file ?? availableName(this.draft.title, format, cwd);
    progress('正在生成并回读 ' + formatNames[format] + ' 正文…');
    this.submitted.push(outputPath);
    return presentationCall('export_office_document', { ...this.draft, outputPath, format });
  }
}
