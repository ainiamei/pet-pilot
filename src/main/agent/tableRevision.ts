import { normalize, parseTabLookup } from './tabLookupIntent';

export type TableRevision =
  | { kind: 'stop' }
  | { kind: 'preview' }
  | { kind: 'rename'; filename: string }
  | { kind: 'columns'; labels: string[] };

/** Accept only a workbook basename that can be used on either desktop platform. */
export function isWorkbookFilename(filename: string): boolean {
  return (
    /^[\p{L}\p{N}_()（） -][\p{L}\p{N}_()（） .-]{0,99}\.xlsx$/iu.test(filename) &&
    filename === filename.trim() &&
    !filename.includes('..') &&
    Buffer.byteLength(filename) <= 240 &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)\s*\./i.test(filename)
  );
}

const noWrite =
  /^(?:先?(?:别|不要|不用|不再|不)(?:导出|保存)(?:文件)?了?|(?:don't|do not)\s+(?:save|export)(?: the file)?)$/iu;
const stop =
  /^(?:先?(?:停止|取消)(?:(?:本次)?(?:导出|保存))?|(?:stop|cancel)(?: (?:the )?(?:export|save|exporting|saving))?)$/iu;
const preview = /^(?:(?:只|仅)(?:预览(?:结果|表格)?|看结果|显示结果)|preview only|only preview)$/iu;
const rename =
  /^(?:(?:(?:把|将)?文件名(?:改|换)|改名|重命名|更名)(?:为|成)\s*|rename\s+(?:(?:the file|it)\s+)?to\s+)(.+)$/iu;
const columns = /^(?:(?:只|仅)(?:保留|导出)\s*|(?:keep|export)\s+only\s+)(.+)$/iu;
const otherAction =
  /并|然后|同时|再|发给|转发|发送|上传|覆盖|追加|改名|改成|更名|命名|预览|保留|停止|取消|不要|不用|无需|\b(?:then|also|rename|send|upload|overwrite|append|keep|preview|stop|cancel|share|print|email it|not)\b/iu;
const ambiguous =
  /^(?:全部|所有|部分|一些|其他|这些|指定|all )?(?:数据|结果|信息|列|行|字段|列表|表格|记录|all|data|results?|rows?|fields?|columns?|tables?)?$|\band\b/iu;
const scopeChange =
  /的|为|是(?!否)|或|且|筛选|跨页|翻页|滚动|[吗呢]$|(?:前|后|第)\s*[\p{N}一二三四五六七八九十两几]+|\b(?:or|where|from|filter|except|without|rows?|pages?)\b/iu;

function parseColumns(selection: string): TableRevision | undefined {
  if (!/^[\p{L}\p{N}][\p{L}\p{N} _,，、-]*$/u.test(selection) || scopeChange.test(selection)) return;

  // Reuse the page query's field limits, separators and forbidden actions.
  const query = parseTabLookup('list the ' + selection + ' from the current table');
  if (query?.scope.kind !== 'list' || query.scope.filter) return;
  const labels = query.labels.map((label) => label.replace(/\s*列$/u, ''));
  if (labels.some((label) => ambiguous.test(label)) || new Set(labels.map(normalize)).size !== labels.length)
    return;
  return { kind: 'columns', labels };
}

/** Recognize one change to an export. The caller must check labels against the original selection. */
export function parseTableRevision(text: string): TableRevision | undefined {
  if (typeof text !== 'string' || text.length > 300 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}?？]/u.test(text)) return;
  const command = text
    .normalize('NFC')
    .trim()
    .replace(/[。！!.]$/, '')
    .trim()
    .replace(/^(?:请\s*(?:帮我\s*)?|please\s+)/iu, '');
  if (stop.test(command) || noWrite.test(command)) return { kind: 'stop' };
  const parts = command.split(/\s*[,，]\s*/u);
  if (
    preview.test(command) ||
    (parts.length === 2 &&
      parts.some((part) => preview.test(part)) &&
      parts.some((part) => noWrite.test(part)))
  ) {
    return { kind: 'preview' };
  }

  const target = rename.exec(command)?.[1];
  if (target) {
    const quoted = /^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」)$/u.exec(target);
    const filename = quoted ? (quoted[1] ?? quoted[2] ?? quoted[3]) : target;
    if (
      (!quoted && /\s/u.test(filename)) ||
      !isWorkbookFilename(filename) ||
      /\.xlsx.+/i.test(filename) ||
      otherAction.test(filename)
    )
      return;
    return { kind: 'rename', filename };
  }

  const selection = columns.exec(command)?.[1];
  if (selection && !otherAction.test(selection)) return parseColumns(selection);
}
