import { parseTabLookup, type PageLookup } from './tabLookupIntent';

export type TabExport = { lookup: PageLookup; filename?: string } | { clarification: string };

const source =
  /^(?:(?:当前|本|该|这个)?(?:已授权|授权|已接管)?的?(?:网页|页面|标签页)|当前页|这页|本页|(?:当前|已授权|已接管)的?表格)\s*/u;
const unsupported =
  /全站|跨页|所有页|全部页|每一?页|翻页|下一页|所有表格|全部表格|其他页面|并且|或者|同时|接着|再发|发给|发到|覆盖|追加|合并|筛选|包含|大于|小于|不等于|不为|不是|\b(?:all pages|across|entire site|next page|all tables|append|overwrite|merge|mail|email to|contains|or|not)\b/iu;
const ambiguous =
  /^(?:全部|所有|部分|一些|相关|这些|指定|所需|可见|all )?(?:数据|内容|结果|信息|列|字段|列表|表格|订单|记录|全部|所有|all|data|results?|rows?|fields?|columns?|tables?)$/iu;
const clarify = {
  clarification:
    '请指定当前页的一张表格或要导出的列名。只支持单个精确筛选条件，例如「把当前表格中状态为待发货的订单号和金额导出为订单.xlsx」。'
};

function destination(target: string): { filename?: string } | undefined {
  if (
    /^(?:(?:一个|一份)\s*)?(?:excel|\.?xlsx)(?:\s*(?:文件|表格?|工作簿|格式|spreadsheet|workbook|file))?$/i.test(
      target
    )
  )
    return {};
  const quoted = /^(?:"([^"]+)"|“([^”]+)”|「([^」]+)」)$/.exec(target);
  const filename = quoted ? (quoted[1] ?? quoted[2] ?? quoted[3]) : target;
  if (
    (!quoted && /\s/.test(filename)) ||
    !/^[\p{L}\p{N}_()（）-][\p{L}\p{N}_()（） .-]*\.xlsx$/iu.test(filename) ||
    /\.xlsx.+|并|然后|发送|上传|覆盖|追加|\b(?:and|then|send|upload)\b/i.test(filename)
  )
    return;
  return { filename };
}

// An omitted or invalid projection must never expand to the entire table.
function project(lookup: PageLookup | undefined, whole: boolean): PageLookup | undefined {
  if (!lookup) return;
  const { scope, labels } = lookup;
  if (scope.kind === 'list' && scope.filter) {
    const { label, value } = scope.filter;
    if (/和|与|以及|或|且|等于|的|\band\b/i.test(label + ' ' + value)) return;
  }
  if (whole && scope.kind === 'list' && labels.length === 1) return { scope, labels: [] };
  if (labels.some((label) => ambiguous.test(label) || /的|等于|为|是(?!否)|且|或|并/.test(label))) return;
  return lookup;
}

function chineseLookup(subject: string, fromPage: boolean): PageLookup | undefined {
  const page = source.exec(subject);
  if (!page) {
    const lookup = parseTabLookup('查询' + subject);
    return lookup?.scope.kind === 'records' ? project(lookup, false) : undefined;
  }
  const rest = subject.slice(page[0].length);
  const table = page[0].includes('表格');
  const nested = !table && /^(?:上|里|中)?的?(?:可见的?)?表格(?=$|[上里中的\s])\s*/u.exec(rest);
  const detail = nested ? rest.slice(nested[0].length) : rest;
  const wholeTable = !detail && (table || Boolean(nested));
  let columns = wholeTable ? '整表' : detail.replace(/^(?:上|里|中)?(?:显示的|的)?\s*/u, '');
  if (fromPage) columns = columns.replace(/^(?:读取|提取|列出|查询|查看)\s*/u, '');
  if (!columns) return;
  const lookup = parseTabLookup('列出当前表格的' + columns);
  const selection =
    lookup?.scope.kind === 'list' && lookup.scope.filter
      ? columns.slice(columns.lastIndexOf('的') + 1).trim()
      : columns;
  const whole = /^(?:整表|整张表格?|(?:全部|所有)(?:列|字段|记录|行)|记录)$/u.test(selection);
  return project(lookup, whole);
}

function englishLookup(match: RegExpExecArray): PageLookup | undefined {
  const [, columns, page, condition] = match;
  if (!columns && !/table$/i.test(page)) return;
  const whole = !columns || /^(?:all (?:rows|columns|records)|records)$/i.test(columns);
  const query = 'list ' + (columns ?? 'records') + ' from the current table' + (condition ?? '');
  return project(parseTabLookup(query), whole);
}

/** Only an explicit, standalone export of a fresh page query can create a workbook. */
export function parseTabExport(prompt: string): TabExport | undefined {
  if (prompt.length > 300 || /[\r\n?？]/.test(prompt)) return;
  const text = prompt
    .normalize('NFC')
    .trim()
    .replace(/[。！!.]$/, '')
    .trim();
  if (
    !/excel|xlsx/i.test(text) ||
    /不要|不用|别把|别将|无需|禁止|取消(?:导出|保存)|怎么|如何|为什么|能否|示例|教程|刚才|上次|上一条|上面的|[吗呢]$|\b(?:don't|do not|never|how to)\b/i.test(
      text
    )
  )
    return;
  const english = /^(?:please\s+)?(?:export|save)\s+(?:the\s+)?(.+?)\s+(?:as|to|into)\s+(.+)$/i.exec(text);
  let subject: string;
  let target: string;
  let lookup: PageLookup | undefined;
  if (english) {
    [, subject, target] = english;
    const page =
      /^(?:(.+?)\s+(?:from|on|in)\s+(?:the\s+)?)?((?:current|this|authorized) (?:table|page|tab))( where .+)?$/i.exec(
        subject
      );
    if (!page || (!page[1] && /^this table$/i.test(page[2]))) return;
    lookup = englishLookup(page);
  } else {
    const request = text.replace(
      /^(?:请)?(?:帮我|麻烦你|直接)?(?:把|将|列出|读取|查询|查一下|提取|查看)?\s*/u,
      ''
    );
    // In a leading export command, 为 may first introduce an equality filter.
    const parts =
      /^(?:导出|保存)(.+?(?:为.+?的.+?)?)(?:到|至|为)\s*(.+)$/u.exec(request) ??
      /^(.+?)(?:导出|另存|保存)(?:成|为|到|至)?\s*(.+)$/u.exec(request) ??
      /^(.+?)存(?:成|为|到|至)\s*(.+)$/u.exec(request);
    if (!parts) return;
    subject = parts[1]
      .trim()
      .replace(/^(?:从|在)\s*/u, '')
      .replace(/(?:[,，]\s*)?(?:并且?|并将结果)?$/u, '')
      .trim();
    target = parts[2].trim();
    lookup = chineseLookup(subject, /^(?:从|在)/u.test(request));
    if (!lookup && !source.test(subject)) return;
  }
  if (!/excel|xlsx/i.test(target)) return;
  if (!lookup || unsupported.test(subject)) return clarify;
  const output = destination(target);
  if (!output)
    return { clarification: '请只指定一个 Excel 文件名，例如「订单.xlsx」，并将其他操作单独提出。' };
  return { lookup, ...output };
}
