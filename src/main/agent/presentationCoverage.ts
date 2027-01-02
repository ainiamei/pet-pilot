import { presentationLineCount } from '../export/presentationLines';
import { measurements } from './rewriteIntegrity';
import type { GridRecord } from '../office/documentGrids';

export interface SourcePassage {
  name: string;
  location?: string;
  heading: string;
  text: string;
  required: boolean;
  record?: GridRecord;
}

// A request to keep every item applies to the body, not to an unrelated
// instruction in the attachment or a quoted title such as "全部要点".
export const noOmissions =
  /(?:不要|不能|不得|不许|不可|请勿|不)(?:漏掉|遗漏|省略|删减)(?:任何|任意|其中)?(?:一条|一个)?(?:正文|条目|内容|要点|条款|段落|步骤|事项|项目|原文|清单项)?(?=$|[，,。；;！!\s])/gu;

export function preserveAll(prompt: string) {
  const command = prompt.replace(/[「“《"][^」”》"\n]+[」”》"]/gu, '').replace(noOmissions, '保留全部要点');
  return /(?<!不|不要|无需|不用|不必|不需要)(?:完整保留|保留(?:以下|上面|附件中|其中|原文中|文档中)?(?:全部|所有|每一?条|每一?个)|(?:全部|所有)(?:条目|内容|要点|条款|段落|步骤|事项|项目|原文|清单项)?(?:都要|都需|都|必须|需要|务必)?保留)(?:的?(?:正文|条目|内容|要点|条款|段落|步骤|事项|项目|原文|清单项))?(?=$|[，,。；;！!\s])|\b(?:keep|preserve|include)\s+(?:all|every)\s+(?:items?|points?|paragraphs?|steps?|clauses?)\b/iu.test(
    command
  );
}

function owner(text: string, heading: string) {
  return (
    /(?:责任人|负责人|经办人|牵头人)\s*(?:为|是|[:：])\s*[\p{L}]{2,}|(?:^|[，,；;。由])(?:由)?[\p{L}·]{2,12}(?:负责(?!人)|牵头(?!人))|由[\p{L}·]{2,10}(?:审核|签字|确认|审批|交付|跟进|执行|复核)/u.test(
      text
    ) ||
    (/^(?:负责人|责任人|经办人|牵头人)$/u.test(heading) && /^[\p{L} ·、]{2,24}$/u.test(text))
  );
}

function ceiling(text: string, heading: string) {
  const budget = /预算|经费|费用|成本|采购款/u;
  return Array.from(measurements(text)).some(({ prefix, figure, limit }) => {
    if (!/元|人民币|英镑|美金|[$¥€£]|USD|CNY|RMB|HKD|EUR|GBP|JPY/iu.test(figure)) return false;
    if (budget.test(prefix)) return limit === '上限' || /封顶|限额|最高/u.test(prefix);
    return (
      budget.test(heading) &&
      /^(?:为|是|上限|限额|不超过|不得超过|不高于|最多|[:：]|\s)*$/u.test(prefix) &&
      (limit === '上限' || /上限|限额/u.test(heading))
    );
  });
}

function acceptance(text: string, heading: string) {
  return (
    /(?:未|未经|没有|通过|完成|确认|达到|满足|经(?=过|审核|复核|验收)).{0,24}(?:不得(?!超过|低于)|禁止|方可|才可|才能|方能|才允许|不予|不可)|(?:验收|放行|交付|复核)(?:条件|标准|前提|要求)?(?:为|是|[:：]|前必须|须|需|必须).{2,}/u.test(
      text
    ) ||
    (/验收条件|验收标准|放行条件/u.test(heading) && text.length >= 4)
  );
}

function deadline(text: string) {
  return /(?:截止|最迟|截至|期限|限期|须于|需于|必须于).{0,10}(?:\d|周[一二三四五六日]|月底|月末|季度末|工作日)|(?:\d+[日号]|周[一二三四五六日]|月底|月末|季度末)(?:之前|前)(?:完成|交付|提交|上报|报送)/u.test(
    text
  );
}

const fields: ReadonlyArray<{
  terms: RegExp;
  matches: (text: string, heading: string) => boolean;
  cell: (value: string) => boolean;
}> = [
  { terms: /负责人|责任人|经办人|牵头人/u, matches: owner, cell: (value) => /\p{L}{2}/u.test(value) },
  {
    terms: /预算上限|经费上限|费用上限|预算限额/u,
    matches: ceiling,
    cell: (value) =>
      !/(?:下限|至少|不低于|不少于|≥)/u.test(value) &&
      (/[\d０-９]/u.test(value) || ceiling(value, '预算上限'))
  },
  {
    terms: /验收条件|验收标准|放行条件|验收前提/u,
    matches: acceptance,
    cell: (value) => /[\p{L}\d]{2}/u.test(value)
  },
  {
    terms: /截止日期|截止时间|交付期限|最后期限/u,
    matches: deadline,
    cell: (value) => deadline('截止' + value) || /\d{1,2}[:：]\d{2}/u.test(value)
  }
];

/** Reserve the original decision text before allowing any ranking. A keyword
 * in a heading, agenda or list of missing items cannot satisfy a request. */
export function reserveFields(prompt: string, rows: SourcePassage[]) {
  const requests = Array.from(
    prompt
      .replace(/[「“《"][^」”》"\n]+[」”》"]/gu, '')
      .matchAll(/(?<!不|不要|不用|无需|不必|不需要)(?:保留|必须包含|必须写明|务必列出)([^。；;\n]{1,120})/gu),
    (m) => m[1]
  ).flatMap((part) => part.split(/[、，,和及与]/u));
  const labels = new Set<string>();
  const missing = new Set<string>();
  const gaps = new Map<string, string>();
  for (const item of requests) {
    const name = item
      .trim()
      .replace(/^(?:必须|务必|需要)?保留/u, '')
      .replace(/^(?:各|每个|各个|所有|全部)(?:项目|部门|区域|团队|任务|批次)的?/u, '')
      .replace(/^(?:各项|所有|每项|各自|全部|原文中的?|附件中的?|原有的?|原来的?|相应的?)/u, '');
    const field = fields.find((f) => f.terms.test(name));
    if (!field) continue;
    const match = field.terms.exec(name);
    if (!match) continue;
    const subject = name.slice(0, match.index).replace(/的$/u, '').trim();
    if (!/^[\p{L}\p{N}· -]{0,20}$/u.test(subject)) continue;
    const label = subject + match[0];
    if (labels.has(label)) continue;
    const found = rows.filter(({ text, heading, record, name: filename, location }) => {
      if (record) {
        if (subject && !heading.includes(subject) && !record.cells.some((cell) => cell.includes(subject)))
          return false;
        const columns = record.headers.flatMap((header, i) => (field.terms.test(header) ? [i] : []));
        if (columns.length) {
          for (const i of columns) {
            const value = record.cells[i];
            if (
              !value ||
              /^(?:(?:[-—/]+|无|N\/A|未知)$|未填|未提供|待定|待补充|待确认|待分配|尚未确定|暂无|另行通知|暂未申报)/iu.test(
                value
              ) ||
              !field.cell(value)
            ) {
              missing.add(label);
              if (location && !gaps.has(label)) gaps.set(label, filename + ' · ' + location);
              return false;
            }
          }
          return true;
        }
      }
      // Another clause can report a different team's figures. An amount's
      // thousands separators are part of the number, not a subject boundary.
      const parts = subject ? text.split(/[，；;。]|,(?!\d{3}(?:\D|$))/u) : [text];
      return parts.some(
        (part) =>
          (!subject || heading.includes(subject) || part.includes(subject)) &&
          !/待定|待补充|待确认|尚未确定|暂无|另行通知|暂未申报/u.test(part) &&
          field.matches(part, heading)
      );
    });
    if (!found.length) missing.add(label);
    for (const row of found) row.required = true;
    labels.add(label);
  }
  if (missing.size) {
    const details = [...missing].map(
      (label) => '「' + label + '」' + (gaps.has(label) ? '（' + gaps.get(label) + '）' : '')
    );
    throw Error('资料中找不到可核对的' + details.join('、') + '，请补充原文。');
  }
  return [...labels];
}

// Keep the exporter’s nine-line capacity. Rows are indivisible, in source
// order. Counting backwards gives the minimum pages for every remaining suffix.
const capacity = 9;
function budget(rows: SourcePassage[], all: boolean) {
  const costs = rows.map((row) => (all || row.required ? presentationLineCount(row.text) : 0));
  const suffix = new Uint32Array(rows.length + 1);
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const cost = costs[i];
    if (cost > capacity) return;
    suffix[i] = suffix[i + 1];
    if ((used === 0 && cost > 0) || used + cost > capacity) {
      suffix[i]++;
      used = 0;
    }
    used += cost;
  }
  return { costs, suffix };
}

/** Keep sections together where possible. Adjacent groups merge before any text is dropped. */
function partition<T extends SourcePassage>(groups: T[][], target: number) {
  const size = (a: T[]) => a.reduce((n, row) => n + presentationLineCount(row.text), 0);
  const rows = groups.flat();
  if (rows.length < target)
    throw Error('资料只有 ' + rows.length + ' 条正文，无法支撑指定页数。请减少页数或补充材料。');
  if (groups.length > 80) {
    groups = Array.from({ length: target }, (_, i) =>
      rows.slice(Math.floor((i * rows.length) / target), Math.floor(((i + 1) * rows.length) / target))
    );
  }
  while (groups.length > target) {
    let best = 0;
    let cost = Infinity;
    const sizes = groups.map(size);
    for (let i = 0; i < groups.length - 1; i++) {
      const mixed = groups[i].at(-1)?.name !== groups[i + 1][0].name;
      const weight = sizes[i] + sizes[i + 1] + (mixed ? rows.length * 4 : 0);
      if (weight < cost) {
        best = i;
        cost = weight;
      }
    }
    groups.splice(best, 2, groups[best].concat(groups[best + 1]));
  }
  while (groups.length < target) {
    const weights = groups.map((g) => (g.length > 1 ? size(g) : 0));
    const index = weights.indexOf(Math.max(...weights));
    const group = groups[index];
    const mid = Math.ceil(group.length / 2);
    groups.splice(index, 1, group.slice(0, mid), group.slice(mid));
  }
  return groups;
}

/** Retain the normal section layout if it fits. Otherwise find ordered cuts
 * that leave room for every remaining required item and every requested page. */
export function planExcerpts<T extends SourcePassage>(
  groups: T[][],
  requested: number | undefined,
  all: boolean
) {
  const rows = groups.flat();
  const minimum = budget(rows, false);
  if (!minimum) throw Error('必须保留的单条原文过长，请拆分为较短的段落。');
  const needed = minimum.suffix[0];
  if (needed > 31) throw Error('正文含封面至少需要 ' + (needed + 1) + ' 页，请分批制作。');
  if (requested !== undefined && requested - 1 < needed)
    throw Error('完整保留指定内容至少需要 ' + (needed + 1) + ' 页（含封面），请增加页数。');
  const target =
    requested === undefined
      ? Math.min(31, Math.max(needed, Math.min(groups.length, 10), Math.ceil(rows.length / 4)))
      : requested - 1;
  const pages = partition(groups, target);
  const full = all ? minimum : rows.length <= target * 5 ? budget(rows, true) : undefined;
  const useFull = full && full.suffix[0] <= target;
  const { costs, suffix } = useFull ? full : minimum;
  let offset = 0;
  const fits = pages.every((page) => {
    const sizes = costs.slice(offset, offset + page.length);
    offset += page.length;
    return sizes.reduce((total, n) => total + n, 0) <= capacity && sizes.filter(Boolean).length <= 5;
  });
  if (fits) return pages;
  const result: T[][] = [];
  let start = 0;
  for (let left = target - 1; left > 0; left--) {
    const ideal = (rows.length - start) / (left + 1);
    let end = 0,
      used = 0,
      weight = Infinity;
    for (let i = start; i < rows.length - left; i++) {
      used += costs[i];
      if (used > capacity) break;
      if (suffix[i + 1] > left) continue;
      const split = rows[i].name === rows[i + 1].name && rows[i].heading === rows[i + 1].heading;
      const score = Math.abs(i + 1 - start - ideal) + (split ? 1 : 0) + Math.max(0, used - 5);
      if (score < weight) {
        end = i + 1;
        weight = score;
      }
    }
    if (end <= start) throw Error('无法在指定页数内保留全部必需内容。');
    result.push(rows.slice(start, end));
    start = end;
  }
  result.push(rows.slice(start));
  return result;
}
