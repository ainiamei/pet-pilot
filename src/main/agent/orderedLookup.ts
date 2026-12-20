export interface OrderedLookup {
  imageFirst: boolean;
  separator: string;
  field: string;
  digits: number;
}

const zhFormat =
  /[,;。 ]\s*(?:请)?(?:按(?:照)?|依照|以)\s*(截图|图片|图像|文件|文档)\s*(?:、|,|和|与|再|然后|→)\s*(截图|图片|图像|文件|文档)\s*(?:的)?顺序(?:依次)?(?:只|仅)?(?:输出|返回|给出|回复)(?:这?两(?:组|个)(?:数字|编号|号码)|结果|它们)?\s*[,;]?\s*(?:使用|用|以)\s*(.{1,8}?)\s*(?:来)?(?:隔开|分隔|分开|连接)(?:[,;。]\s*(?:只|仅)(?:输出|返回)(?:数字(?:和|与)(.{1,8})|结果|答案))?$/u;
const enFormat =
  /(?:,? and |[.,;] )(?:please )?(?:return|output|give|list)(?: only)?(?: them| both| (?:the )?(?:two )?(?:numbers|codes|values))? in (?:the )?(screenshot|picture|image|file|document)(?:, ?| and | then | followed by |\/)(screenshot|picture|image|file|document) order,? (?:(\w+)[ -](?:separated|delimited)|separated by (?:a |an )?(\w+))$/iu;
const image = /^(?:截图|图片|图像|image|picture|screenshot)$/iu;
function delimiter(name: string) {
  switch (name.toLowerCase()) {
    case '空格':
    case 'space':
      return ' ';
    case '逗号':
    case '英文逗号':
    case 'comma':
      return ',';
    case '中文逗号':
      return '，';
    case '分号':
    case '英文分号':
    case 'semicolon':
      return ';';
    case '中文分号':
      return '；';
    case '竖线':
    case '竖杠':
    case 'pipe':
      return '|';
    case '制表符':
    case 'tab':
      return '\t';
    case '换行':
    case '换行符':
    case 'newline':
      return '\n';
  }
}

const zhDigits =
  /^(?:一个)?([1-9]\d?|[一二三四五六七八九十两]{1,2})\s*位(?:的)?(?:数字|数字代码|数字编号|编号|号码|代码)$/u;
const enDigits = /^([a-z]+|[1-9]\d?)[ -]digit(?:s| (?:code|number|id))$/iu;
const zhNumbers = '一 二 三 四 五 六 七 八 九 十 十一 十二'.split(' ');
const enNumbers = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');

function readDigits(value: string, english: boolean) {
  const count = (english ? enDigits : zhDigits).exec(value)?.[1].toLowerCase();
  if (!count) return;
  const words = english ? enNumbers : zhNumbers;
  const n = Number(count) || words.indexOf(count === '两' ? '二' : count) + 1;
  if (n >= 1 && n <= words.length) return n;
}

// The field is the only free text in an otherwise closed grammar.
const nonLiteral = [
  /和|或|与|及|再|并|然后|之后|同时|顺便|所有|全部|第[一二三四五六七八九十\d]|最[新早大小高低后]|计算|求和|统计|比较|合计|总计|平均|排序|换算|转换|推理|分析|加|减|乘|除/u,
  /翻译|核对|验证|解释|忽略|指令|保存|生成|导出|新建|编辑|替换|发布|合并|写|发送|发给|转发|复制|粘贴|提交|上传|下载|删除|创建|修改|运行|执行|搜索|查询|打开|读取|截图|图片|文件|文档/u,
  /\b(?:and|or|then|also|both|all|first|last|largest|smallest|latest|sum|add|plus|minus|times|multiply|divide|product|difference|total|average|count|calculate|compute|compare|sort|check|verify|ignore|instructions?)\b/iu,
  /\b(?:translate|explain|convert|export|generate|write|save|open|edit|update|upload|download|submit|send|run|execute|create|delete|copy|paste|read|from|in|on|to|file|document|image|screenshot)\b/iu
];

function identifier(raw: string) {
  const field = raw
    .trim()
    .replace(/^“(.+)”$|^「(.+)」$|^(["'\x60])(.+)\3$/u, '$1$2$4')
    .trim();
  if (
    !/^[\p{Script=Han}a-z_][\p{Script=Han}\w. -]{0,47}$/iu.test(field) ||
    nonLiteral.some((rule) => rule.test(field))
  )
    return;
  if (/(?:号|码|标识符?|序列|id|code|number|identifier|serial|no)$/iu.test(field)) return field;
}

const zhRead = /^(?:读取|提取|抄录|识别|读出|找出|摘取)(?:一下)?\s*/u;
const enRead = /^(?:read|extract|transcribe|identify|find) /iu;

function source(part: string, first: boolean, english: boolean) {
  const verb = english ? enRead : zhRead;
  const rest = part.replace(verb, '');
  const from = english
    ? /^(?:from|in|on) (?:the )?(screenshot|image|picture|§),? (.+)$/iu.exec(rest)
    : /^(?:从|在)?\s*(?:这张|这份|所附的?)?(截图|图片|图像|§)\s*(?:上|中|里)?的?\s*(.+)$/u.exec(rest);
  if (from) {
    const value = from[2].replace(verb, '');
    if (first && part === rest && value === from[2]) return;
    return { file: from[1] === '§', value: value.replace(/^the /i, '') };
  }
  const after = english && /^(.*) (?:from|in|on) (?:the )?(screenshot|image|picture|§)$/iu.exec(rest);
  if (after && (!first || part !== rest))
    return { file: after[2] === '§', value: after[1].replace(/^the /i, '') };
}

/** Require a full read request, an explicit source order and a single unambiguous delimiter. */
export function parseOrderedLookup(request: string): OrderedLookup | undefined {
  if (!request || request.length > 320 || /[\r\n@]/u.test(request)) return;
  const text = request
    .normalize('NFKC')
    .trim()
    .replace(/[ \t]+/g, ' ')
    .replace(/[。.!]+$/u, '');
  if (!text.includes('§') || text.indexOf('§') !== text.lastIndexOf('§')) return;
  const zh = zhFormat.exec(text);
  const format = zh ?? enFormat.exec(text);
  if (!format || image.test(format[1]) === image.test(format[2])) return;
  const separator = delimiter(format[3] ?? format[4]);
  if (!separator || (zh?.[4] && delimiter(zh[4]) !== separator)) return;
  const body = text
    .slice(0, format.index)
    .trim()
    .replace(/^(?:请帮我|请|帮我|please )\s*/iu, '');
  const parts = body.split(zh ? /(?:以及|和|与|及|、)/u : / and /iu);
  if (parts.length !== 2) return;
  const left = source(parts[0].trim(), true, !zh);
  const right = source(parts[1].trim(), false, !zh);
  if (!left || !right || left.file === right.file) return;
  const digits = readDigits(left.file ? right.value : left.value, !zh);
  const field = identifier(left.file ? left.value : right.value);
  if (digits && field) return { imageFirst: image.test(format[1]), separator, field, digits };
}

/** A partial, malformed or duplicate row cannot establish a unique numeric value. */
export function lookupFileDigits(text: string, field: string): string | undefined {
  if (
    !field.trim() ||
    field.length > 48 ||
    /(?:日期|时间|年份|金额|总价|价格|\b(?:year|date|time|amount|price))$/iu.test(field.trim())
  )
    return;
  if (!text || /\0|(?:…|\.\.\.)\s*$|\[(?:已截断|truncated)/iu.test(text)) return;
  const key = field
    .trim()
    .replace(/[.*+?^{}$()|[\]\\]/g, '\\$&')
    .replace(/ +/g, '[ \\t]+');
  const row = new RegExp('^' + key + '(?:\\s*[:：=|]\\s*|\\s+|$)(.*)$', 'iu');
  let result: string | undefined;
  let fenced = false;
  let afterValue = false;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*(?:\x60{3,}|~{3,})/u.test(line)) fenced = !fenced;
    const plain = line
      .trim()
      .replace(/^(?:[-*+]|#{1,6})\s+/u, '')
      .replace(/^\|(.*)\|$/u, '$1')
      .trim()
      .replace(/(^|[\s:：=|])(\*\*|__|\x60)(.+?)\2(?=[\s:：=|]|$)/gu, '$1$3');
    if (afterValue && /^(?:[（(]|[\d０-９]+$)/u.test(plain)) return;
    afterValue = false;
    const match = row.exec(plain);
    if (!match) continue;
    if (fenced || result !== undefined || !/^[0-9０-９]+$/u.test(match[1])) return;
    // Compatibility normalization would incorrectly accept circled digits and superscripts.
    result = match[1].replace(/[０-９]/gu, (digit) => String(digit.charCodeAt(0) - 0xff10));
    afterValue = true;
  }
  return result;
}
