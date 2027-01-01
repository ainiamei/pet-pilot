/** Compare high-impact spans in reading order, including duplicates. These are
 * local checks for omissions and changed facts, not a proof of equivalence. */
const decimal = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`;
const chinese = '[零〇一二两三四五六七八九十百千万亿]{1,16}(?:点[零〇一二三四五六七八九]{1,8})?';
const number = `(?:${decimal}|${chinese})`;
const money = '(?:人民币|美元|港元|欧元|英镑|日元|元|美金|USD|CNY|RMB|HKD|EUR|GBP|JPY)';
const scale = '(?:万亿|千万|百万|千|万|亿)?';
const magnitude = `(?:${scale}${money}|%|‰|个百分点|倍)`;
const ratio = `${number}分之${number}`;
const amount = `(?:[$¥€£]|${money})${number}${scale}(?:${money})?`;
const quantified = `(?:${ratio}|${amount}|${number}${magnitude})`;

function normalized(text: string) {
  return text
    .normalize('NFKC')
    .replace(/−/g, '-')
    .replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '')
    .replace(
      /(?<=[\d])\s+(?=[%\p{L}‰])|(?<=[$¥£€])\s+(?=\d)|(?<=USD|RMB|CNY|HKD|GBP|EUR|JPY|人民币|美元|欧元|英镑)\s+(?=\d)/giu,
      ''
    )
    .replace(/(?<=[万亿千百十])\s+(?=元|美元|港元|欧元|英镑|日元)/gu, '');
}

/** Monetary and proportional claims require a basis even without Arabic digits. */
export function quantitativeClaims(text: string): string[] {
  return normalized(text).match(new RegExp('[+\\-]?' + quantified, 'giu')) ?? [];
}

const qualifier =
  /(?:不超过|不高于|最多|至多|上限|≤|>=|<=|不得超过|不低于|至少|不少于|下限|≥|超过|高于|低于|少于|[<>]|预估|预计|估算)\s*(?:为|是|[：:])?\s*$/u;
function bound(prefix: string) {
  const marker = qualifier.exec(prefix)?.[0];
  if (!marker) return '';
  if (/不超过|不高于|最多|至多|上限|≤|<=|不得超过/.test(marker)) return '上限';
  if (/不低于|至少|不少于|下限|≥|>=/.test(marker)) return '下限';
  if (/低于|少于|</.test(marker)) return '低于';
  if (/高于|超过|>/.test(marker)) return '高于';
  return '预估';
}

// Retain the local context of each measurement. Page counts, time limits and
// dates are handled separately by the presentation planner and reviewer.
const quantity =
  decimal + scale + '(?:台|套|辆|名|人(?!民币)|户|件|箱|吨|公斤|千克|公里|单(?!位)|笔|kg\\b|km\\b)';
const withUnits = new RegExp('[+\\-]?(?:' + quantified + '|' + quantity + ')', 'giu');

export function* measurements(text: string) {
  const value = normalized(text);
  let start = 0;
  for (const match of value.matchAll(withUnits)) {
    const prefix =
      value
        .slice(start, match.index)
        .split(/[,;。!?、\n]/u)
        .at(-1) ?? '';
    const figure = match[0];
    start = match.index + figure.length;
    yield { prefix, figure, limit: bound(prefix) };
  }
}

function measuredValues(text: string) {
  const value = normalized(text);
  return Array.from(value.matchAll(new RegExp('[+\\-]?' + quantified, 'giu')), (m) => ({
    figure: m[0],
    limit: bound(value.slice(0, m.index))
  }));
}

/** A cited value cannot discharge an explicit limit with its direction reversed. */
export function missingFigure(request: string, visibleLines: readonly string[]) {
  const required = measuredValues(request);
  if (!required.length) return;
  const seen = visibleLines.flatMap(measuredValues);
  return required.find(({ figure, limit }) => {
    const matches = seen.filter((item) => item.figure === figure);
    return (
      !matches.some((item) => !limit || item.limit === limit) ||
      (!!limit && matches.some((item) => item.limit && item.limit !== limit))
    );
  });
}

const measure =
  '(?:个?工作日|个?自然日|个?月|季度|周|星期|年|日|天|小时|分钟|毫秒|秒|时|点半|点|吨|公斤|千克|克|米|公里|毫升|升|千瓦时|页|件|人|处|次|笔|套|份|台|名|张|个|亿元|万美元|元|万|亿|GB|MB|kg|km|ms|mm|hours?\\b|days?\\b|weeks?\\b)';
const values = new RegExp(
  '[+\\-]?(?:' + quantified + '|' + decimal + '(?:' + measure + ')?|' + chinese + measure + ')',
  'giu'
);
const constraint =
  /不低于|不高于|不超过|不少于|不多于|不得|不能|不可|无须|无需|严禁|禁止|拒绝|未完成|未通过|未|尚未|没有|不|避免|防止|必须|务必|必需|仅限|只限|仅|除非|否则|方可|才可|至少|至多|上限|下限|大于|小于|低于|高于|超过|最多|最少|以上|以下|以内|以外|截止|截至|逾期|原始|原件|正式|临时|暂缓|待定|拟定|预计|预估|估算|可能|约为|立即|之前|之后|(?<=[年月日天周时分秒点\d]|通过|同意|审批|审核|复核|验收|签署|批准|开始|结束|交付|完成|执行|开工|付款|签字|生效|生效日|上线|入职|到期)[前后内]|<=|>=|[<>≤≥]|\b(?:not|never|without|before|after|only|must|unless|at least|at most|cannot|until|no|original|prohibited|estimated)\b/giu;
// Keep independently checkable actions when clauses are combined or compressed.
const operations =
  /记录|登记|上报|报送|签字|签署|留存|归档|付款|退款|复审|审核|审批|确认|交付|备份|提交|删除|发送|上传|下载|发货|收货|开票|交接|放行|报销|撤回|保存|取消|退回|作废|加密|销毁/gu;
const role =
  /负责人|责任人|经办人|申请人|收件人|审核人|审批人|复核人|法定代表人|主管|总监|经理|组长|主任|总裁|财务|法务|客服|客户|管理员|专员|工程师|领导|董事会|供应商|承包商|甲方|乙方|丙方|[甲乙丙丁]组/gu;
const identifiers =
  /[A-Za-z][A-Za-z0-9._+-]*@[\w.-]+|[A-Za-z]+[-_.:/]?\d[\w.:/-]*|\b[A-Z]{2,}\b|《[^《》\n]+》|「[^「」\n]+」|“[^“”\n]+”/gu;
const assignee =
  /(?:由|交给|发给|移交|分配给|指派|转交|上报|通知|抄送|向(?=[\p{Script=Han}]{2,5}(?:付款|申请|汇报|报告|支付))|报送|收件人[:：]|负责人[:：])([\p{Script=Han}]{2,10}?)(?=负责|审核|复核|审批|签字|确认|验收|处理|跟进|付款|申请|汇报|报告|支付|[，,。；;、\s]|$)|(?:^|[，,。；;、\s])(?!(?:必须|应|请)?由)([\p{Script=Han}]{2,5}?)(?=负责|担任|牵头)|\b(?:by|to|from)\s+([A-Z][a-z]+(?: [A-Z][a-z]+)?)\b/gu;

export function rewriteFacts(text: string) {
  const found: { index: number; value: string }[] = [];
  const seen = new Set<string>();
  const prepared = normalized(text);
  for (const pattern of [values, constraint, role, identifiers, assignee, operations]) {
    for (const match of prepared.matchAll(pattern)) {
      const token = match[1] ?? match[2]?.replace(/^请?由|^请/u, '') ?? match[3] ?? match[0];
      const value = token.replace(/^之前$/, '前').replace(/^之后$/, '后');
      const index = (match.index ?? 0) + match[0].indexOf(token);
      const id = index + '/' + value;
      if (value && !seen.has(id)) found.push({ index, value });
      seen.add(id);
    }
  }
  return found.sort((left, right) => left.index - right.index).map(({ value }) => value);
}

export function rewriteIssue(
  before: string,
  after: string,
  locked: readonly string[] = []
): string | undefined {
  if (
    !after.trim() ||
    after.length > Math.max(160, before.length * 2) ||
    /<\|.*?\|>|<\/?(?:tool_call|function|parameter|think|script|system|assistant|tool_response)\b|^(?:\x60{3}|#)|https?:\/\/|TODO|待补充/iu.test(
      after
    )
  )
    return '正文格式异常';
  if (before === after) return;
  if (locked.some((term) => before.split(term).length !== after.split(term).length))
    return '指定保留的文字发生变化';
  const previous = rewriteFacts(before);
  const next = rewriteFacts(after);
  const index = previous.findIndex((token, i) => token !== next[i]);
  if (index >= 0)
    return '保留原文中的「' + previous[index].slice(0, 32) + '」及其顺序，不要改变责任人、条件、数字或单位';
  if (next.length > previous.length) return '删去原文没有的条件、人物、数字或单位';
  if (
    before.length >= 6 &&
    /\p{Script=Han}/u.test(before) &&
    !Array.from(before.matchAll(/(?=(\p{Script=Han}{2}))/gu), (m) => m[1]).some((word) =>
      after.includes(word)
    )
  )
    return '保留本条的对象与动作，勿调换其他行';
}
