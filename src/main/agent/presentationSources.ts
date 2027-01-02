import { type BigIntStats, lstatSync, realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { ChatMessage } from '../../shared/types';
import { noOmissions } from './presentationCoverage';
import { inlineFigures, type FigureBrief } from './inlineFigures';
import type { ChartTextRevision } from './chartText';
import { speechRequest } from './presentationSpeech';
import { ChartCorrectionIssue, type CorrectionPlan } from './chartCorrections';
import { reviewIntent } from './metricReview';
import { extractChartWindow } from './chartWindow';
import type { ChartSource, SlideSeries } from '../../shared/presentation';
import { tableSource, type TableSource, type ChartKind } from './presentationTables';
import { chartSelection } from './chartSelectionIntent';
import type { ChartSelection } from '../office/chartSelection';
import { readWordOutline } from '../office/officeFile';
import type { DocumentGrid } from '../office/documentGrids';
import { extractPdfTextUniversal } from '../office/pdfExtractor';
import { captureFileVersion, matchesFileVersion } from '../store/fileVersionGuard';

const maxBytes = 12 * 1024 * 1024;
const maxCharacters = 120000;

export interface DocumentSource {
  name: string;
  body: string;
  grids?: DocumentGrid[];
  kind: 'word' | 'pdf' | 'text';
  lineOffset?: number;
  fallbackTitle?: string;
  fromAnswer?: boolean;
  verify?: () => void;
}

export interface SourceRequest {
  files: string[];
  chartSpeech?: boolean;
  figures?: FigureBrief;
  chartText?: ChartTextRevision;
  review?: ChartSource['review'];
  corrections?: CorrectionPlan;
  chart?: ChartKind;
  sheet?: string;
  selection?: ChartSelection;
  window?: ChartSource['window'];
  revision?: {
    origin: ChartSource['origin'];
    tableId?: string;
    refresh?: {
      sourceId: string;
      binding: NonNullable<ChartSource['tableBinding']>;
      expected: BigIntStats;
      reset: boolean;
    };
    instruction?: ChartSource['instruction'];
    resizeFrom?: string;
    verify: () => void;
  };
  chat?: string | ChatMessage;
  note?: DocumentSource;
  locks: string[];
  title?: string;
  localOnly: boolean;
}

/** Read a self-contained series, a pasted table or an explicit reference to the last answer. */
export function chatTableInput(
  prompt: string,
  previous?: ChatMessage
): { command: string; chat: string | ChatMessage; figures?: FigureBrief; chartSpeech?: boolean } | undefined {
  if (prompt.length > 120000) return;
  const start = prompt.search(/\r?\n[ \t]*\|[^\r\n]+\|\s*\r?\n[ \t]*\|[ \t:-]*-[- :|]*\|/u);
  if (start > 0) {
    const body = prompt.slice(start).trim();
    if (body.split(/\r?\n/).every((line) => /^\s*\|.*\|\s*$/u.test(line)))
      return { command: prompt.slice(0, start), chat: body };
  }
  // Excel and Google Sheets place tab-separated cells on the clipboard.
  const pasted = prompt.search(/\r?\n[^\n\t]+\t[^\n]+\r?\n/u);
  if (pasted > 0) {
    const body = prompt.slice(pasted).replace(/^\r?\n|\r?\n$/gu, '');
    const lines = body.split(/\r?\n/u);
    if (lines.length >= 3 && lines.every((line) => line.includes('\t')))
      return { command: prompt.slice(0, pasted), chat: body };
  }
  const previousTable =
    /(?:上面|上述|上条|上一条|上次|刚才|刚刚|这张|这个)(?:回复|回答)?(?:中|里)?的?\s*(?:表格?|数据表)/u;
  if (previous && previousTable.test(prompt) && !/附件|文件|读取|工作表/u.test(prompt))
    return { command: prompt.replace(previousTable, '表格'), chat: previous };
  // Markdown and pasted spreadsheet cells above are evidence, never delivery
  // instructions. Only split narration clauses out of a short inline brief.
  const speech = prompt.length <= 1800 && speechRequest(prompt);
  if (speech) {
    const figures = inlineFigures(speech.body.replace(/[,，。；;!！]\s*(?=[,，。；;!！])/gu, ''));
    if (figures) return { ...figures, chat: prompt, chartSpeech: true };
  }
  return inlineFigures(prompt);
}

/** Do not resolve file names from prose or use table cells as instructions. */
export function documentInputs(
  text: string,
  attachments: readonly string[],
  chat?: string | ChatMessage,
  figures?: FigureBrief,
  note?: DocumentSource
) {
  const privatePreference =
    /不(?:要|用|许|可|得|需要)?(?:联网|上传|调用模型|用模型|使用云端|外传)|(?:禁止|无需)(?:联网|上传|调用模型|使用云端|外传)|(?:仅|只)?(?:在|用)?(?:本机|本地)(?:处理|生成|模型)?|断网|离线|\boffline\b|\blocal(?:ly)? only\b/giu;
  const localText = text.replace(privatePreference, ' ');
  // Only remove standalone output exclusions. A source such as “不要用 PDF
  // 附件” must never be mistaken for permission to read that file.
  const intent = localText.replace(
    /(^|[，,。；;！!])\s*(?:请)?(?:不要|不用|禁止|无需|不需要)(?:另行|另外)?(?:输出|导出|生成|另存)(?:为|成)?\s*PDF(?:文件|版)?\s*(?=$|[，,。；;！!])/giu,
    '$1'
  );
  if (
    (!attachments.length && !chat && !note) ||
    !attachments.every(
      (file) => path.isAbsolute(file) && /\.(?:txt|md|markdown|docx|pdf|xlsx|csv|tsv)$/iu.test(file)
    ) ||
    /联网|网络搜索|上网|新闻|外部资料|结合网页|查证|(?:转换为|另存为|生成|输出|导出(?:为|成)?|制作|转(?:换成|成|为)?|和|与|及|以及|and)\s*(?:一[份个]|另[一1]份|an?\s+)?\s*(?:Word|PDF|Markdown)\b|逐字|原封不动|逐页|全文翻译|翻译成|不要使用|忽略附件|不参考|不使用|排除|除外|\b(?:search|compare|translate|exclude|ignore)\b/iu.test(
      intent
    )
  )
    return;
  const files = [...new Set(attachments.map((file) => path.resolve(file)))];
  const titleMatch =
    /(?:主题|主标题|标题|题目|命名)(?:定)?(?:为|叫|是|用|写作|改为|设为|[:：])\s*[「《“"]([^」》”"\r\n]{1,48})[」》”"]/u.exec(
      text
    );
  const locks: string[] = [];
  const commandText = intent.replace(titleMatch?.[0] ?? '', '');
  let command = commandText.replace(
    /(?:原样)?保留\s*((?:[“「"][^”」"\r\n]{1,80}[”」"](?:\s*[、和及与]\s*)?){1,12})/gu,
    (match) => {
      for (const part of match.matchAll(/[“「"]([^”」"\r\n]+)[”」"]/gu)) locks.push(part[1]);
      return ' ';
    }
  );
  for (const file of files) command = command.replaceAll(path.basename(file), '附件');
  let chart: ChartKind | undefined;
  let review: ChartSource['review'];
  let sheet: string | undefined;
  let selection: ChartSelection | undefined;
  let window: ChartSource['window'];
  const sheets = Boolean(chat) || (!note && attachments.every((file) => /\.(?:xlsx|csv|tsv)$/iu.test(file)));
  const hasTables =
    sheets ||
    (!note &&
      attachments.every((file) => /\.(?:xlsx|csv|tsv|md|markdown)$/iu.test(file)) &&
      /图表|柱状图|柱形图|折线图|饼状?图|chart/iu.test(command));
  if (!hasTables && attachments.some((file) => /\.(?:xlsx|csv|tsv)$/iu.test(file))) return;
  if (!hasTables && /对比/.test(command)) return;
  if (!hasTables) command = command.replace(noOmissions, '保留全部要点');
  if (hasTables) {
    if (/\.(?:xlsx|csv|tsv)\b/iu.test(command)) return;
    // A qualified Excel rectangle names a worksheet, never a file to open.
    const qualified =
      /(?:'([^'\r\n]{1,31})'|[「《“"]([^」》”"\r\n]{1,31})[」》”"]|(?<![\p{L}\p{N}_])([\p{L}\p{N}_]{1,31}))\s*!\s*(?=\$?[a-z]{1,3}\$?\d+\s*:)/iu.exec(
        command
      );
    if (qualified) {
      if (files.length !== 1 || !/\.xlsx$/iu.test(files[0])) return;
      sheet = qualified[1] ?? qualified[2] ?? qualified[3];
      command =
        command.slice(0, qualified.index) + ' ' + command.slice(qualified.index + qualified[0].length);
    }
    const selector =
      /(?:[「《“"]([^」》”"\r\n]{1,31})[」》”"]\s*(?:工作表|sheet)|(?:工作表|sheet)\s*[「《“"]([^」》”"\r\n]{1,31})[」》”"])/iu.exec(
        command
      );
    if (selector) {
      if (sheet || files.length !== 1 || !/\.xlsx$/iu.test(files[0])) return;
      sheet = selector[1] ?? selector[2];
      const prefix = command
        .slice(0, selector.index)
        .replace(
          /(?:只|仅)(?:使用|选取|读取|用|取|看|选)\s*(?:(?:附件|Excel|工作簿)\s*(?:里|中)?的?\s*)?$/iu,
          ''
        );
      command = prefix + '附件' + command.slice(selector.index + selector[0].length);
    } else {
      command = command.replace(/(?:全部|所有|各个?)工作表/gu, '附件');
    }
    if (/工作表|\bsheets?\b|第.{0,4}张表/iu.test(command)) return;
    const analysis = reviewIntent(command, figures);
    command = analysis.command;
    if (figures) command = command.replace(/(?:这些|这组|以上|上述|下面的?|以下的?)数据/gu, '资料');
    review = analysis.review;
    if (review?.total) {
      command = command.replace(
        /计算\s*(?=合计|总计|总额|总数|总量|总成本|总销售额|总营收|总人数|总收入|总金额)/gu,
        ''
      );
      if (figures && 'metric' in figures)
        command = command.replace('计算总' + figures.metric, '总' + figures.metric);
    }
    const subset = extractChartWindow(command);
    window = subset.window;
    const scoped = chartSelection(subset.command);
    if (!scoped) return;
    selection = scoped.selection;
    command = scoped.command;
    // Do not swallow a second output, a filter, or a requested computation.
    if (
      /(?:另存(?:为)?|另做|导出(?:为|成)?|生成|制作|及|和|与|and)\s*(?:一[份个])?\s*(?:excel|xlsx|csv|tsv|工作簿)|只[取用看含画做选]|仅[取用看含画做选]|筛选|排[序名]|前\s*\d+|折线和柱|图文|占比分析|同比|环比|预测|估算|堆叠|散点|组合图|双轴|雷达|条形图|瀑布图|计算|汇率|透视|第.{0,3}[列行]|不含|去掉|\b(?:filter|exclude|top|forecast|scatter|stacked)\b/iu.test(
        command
      )
    )
      return;
    const kinds: ChartKind[] = [];
    if (/柱状图|柱形图|\b(?:bar|column) chart/iu.test(command)) kinds.push('column');
    if (/折线图|曲线图|\bline chart/iu.test(command)) kinds.push('line');
    if (/饼图|饼状图|\bpie chart/iu.test(command)) kinds.push('pie');
    if (kinds.length > 1) return;
    chart = kinds[0] ?? 'auto';
    command = command
      .replace(/可编辑|(?:柱状|柱形|折线|曲线|饼状|饼)图|图表|(?:line |column |bar |pie )?charts?\b/giu, ' ')
      .replace(/(?:Excel|xlsx|csv|tsv|工作簿|电子表格|表格|spreadsheet|workbook)/giu, '附件');
  }
  if (/(?:\.(?:txt|md|markdown|docx|pdf|xlsx|csv|tsv)\b)|仅用|只用第|只根据第|只读第|只看第/iu.test(command))
    return;
  const localOnly = localText !== text || /保密|敏感|隐私|内部资料|不可外传|不得外传/.test(text);
  command = command
    .replace(
      /(?:按|根据|利用|结合|基于|以|从|把|将|用|读取|整理|总结)?\s*(?:这些|这份|这个|上传的|已上传的|以下|这几份|所附的?)?\s*(?:附件|附上的|文档|材料|资料|文件(?!夹)|Word|PDF|Markdown|文本文件|attached|attachments?|documents?)\s*(?:里的|中的|内容)?/giu,
      ' 资料 '
    )
    .replace(
      /(?:转换成|转化成|转成|转为|转做|改成|整理为|汇总成|提炼成|整理成|生成一套|\bconvert\b)/giu,
      '制作'
    )
    .replace(
      /(?:把|将|把这份|将这份)?\s*资料\s*(?:转|成)\s*(?=(?:一份)?(?:\d+\s*页)?\s*(?:PPT|幻灯片|演示文稿))/giu,
      '资料制作'
    )
    .replace(/\bfrom\b/giu, ' ');
  const sources: SourceRequest = {
    files,
    locks,
    chart,
    sheet,
    selection,
    window,
    chat,
    figures,
    review,
    title: titleMatch?.[1].trim() ?? figures?.title,
    note,
    localOnly: Boolean(note) || localOnly
  };
  return { command, sources };
}

async function extractPdf(bytes: Buffer, signal: AbortSignal) {
  // The native PDF readers need a pathname. Never reopen the caller's mutable path.
  const directory = await mkdtemp(path.join(tmpdir(), 'intovo-slides-'));
  try {
    const copy = path.join(directory, 'source.pdf');
    await writeFile(copy, bytes, { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    const result = await extractPdfTextUniversal(copy, {
      maxPages: 80,
      maxChars: maxCharacters + 1,
      enableOcr: true
    });
    if (!result.ok || result.engine === 'node_fallback' || result.pageCount > 80)
      throw Error('PDF 未能完整读取，请提供可识读的文档或拆分后重试。');
    if (
      result.engine === 'pdfkit_vision' &&
      (result.text.match(/^--- 第 \d+ 页 ---$/gm)?.length ?? 0) !== result.pageCount
    )
      throw Error('PDF 中有页面未能识读，请核对原件。');
    return result.text;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Holds per-turn snapshots only. Tool receipts and model context never get the raw binary. */
export class PresentationSources {
  private readonly versions = new Map<string, ReturnType<typeof captureFileVersion>>();
  readonly documents: DocumentSource[] = [];
  readonly tables: TableSource[] = [];
  tableBinding?: ChartSource['tableBinding'];
  tableIssue?: ChartCorrectionIssue;
  series?: Array<SlideSeries | undefined>;
  pageOrder?: number[];
  correctedCells?: string[];
  textEdits?: ChartSource['textEdits'];
  noteEdits?: ChartSource['noteEdits'];
  // In creation order, merged at export so private notes never enter tool arguments.
  chartNotes?: ReadonlyMap<number, string>;
  singleTable = false;
  private total = 0;
  constructor(
    readonly request: SourceRequest,
    readonly prompt?: string
  ) {
    if (request.note) this.documents.push(request.note);
    if (request.files.length > 8) throw Error('请将资料分批，每次最多选择 8 份文档。');
    if (new Set(request.files.map((file) => path.basename(file))).size !== request.files.length)
      throw Error('不同目录中有同名资料，请先改名以便核对来源。');
  }

  get tableVersion() {
    if (this.request.files.length === 1) return this.versions.get(this.request.files[0]);
    return undefined;
  }

  get pending() {
    return this.request.files[this.documents.length + this.tables.length];
  }

  readonly verify = () => {
    this.request.revision?.verify();
    this.request.note?.verify?.();
    for (const [file, version] of this.versions) {
      const info = lstatSync(file, { throwIfNoEntry: false });
      if (!info?.isFile() || info.size !== version.size || !matchesFileVersion(file, version))
        throw Error('附件「' + path.basename(file) + '」已变更，请重新添加后再生成。');
    }
  };

  readonly read = async (file: string, signal: AbortSignal) => {
    if (file !== this.pending) throw Error('读取的文件与本次选择的附件不一致。');
    signal.throwIfAborted();
    const name = path.basename(file);
    const chunks: Buffer[] = [];
    const info = lstatSync(file, { bigint: true });
    if (!info.isFile() || info.size > BigInt(maxBytes) || info.nlink !== 1n)
      throw Error('请选择不超过 12 MB 且没有链接的普通文档。');
    const { origin, refresh, tableId } = this.request.revision ?? {};
    // An explicit refresh may accept an editor's atomic save at the same path. Pin
    // the file seen before approval and still check the exact bytes at publication.
    const realPath = origin && 'version' in origin ? origin.version.realPath : realpathSync.native(file);
    const version = captureFileVersion(file, { realPath, chunks, maxBytes }, refresh?.expected ?? info);
    if (
      origin &&
      'version' in origin &&
      !refresh &&
      (origin.version.realPath !== version.realPath ||
        origin.version.identity !== version.identity ||
        origin.version.digest !== version.digest ||
        origin.version.size !== version.size)
    ) {
      if (!tableId) throw Error('原表已变更，请重新添加附件。');
      this.tableIssue = new ChartCorrectionIssue(
        tableId,
        '原表已变更。',
        '确认使用新数据时，请说「按最新原表刷新 PPT」，再继续修改。'
      );
      return this.tableIssue.message;
    }
    this.versions.set(file, version);
    const bytes = Buffer.concat(chunks);
    if (this.request.chart) {
      const input = await tableSource(name, bytes, this.request.sheet, this.request.selection);
      signal.throwIfAborted();
      this.total += JSON.stringify(input.tables).length;
      if (this.total > maxCharacters) throw Error('表格数据量过大，请拆分后再试。');
      this.verify();
      this.tables.push(input);
      return '已读取「' + name + '」的 ' + input.tables.length + ' 张表。';
    }
    const kind = /\.pdf$/iu.test(name) ? 'pdf' : /\.docx$/iu.test(name) ? 'word' : 'text';
    const word = kind === 'word' ? await readWordOutline(file, bytes, maxCharacters) : undefined;
    const body =
      word?.body ??
      (kind === 'pdf'
        ? await extractPdf(bytes, signal)
        : new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    signal.throwIfAborted();
    if (!body.trim() || body.includes('\0')) throw Error('附件「' + name + '」没有可用正文。');
    this.total += body.length;
    if (this.total > maxCharacters) throw Error('文档正文总计超过 12 万字，请拆分后再试。');
    this.verify();
    this.documents.push({ name, body, kind, grids: word?.grids });
    return '已读取「' + name + '」正文，共 ' + body.length + ' 字。';
  };
}
