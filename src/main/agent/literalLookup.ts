import { scanMentions } from '../../shared/contextMention';

// Match both clauses in full. A request for a terse answer alone says nothing
// about how much reasoning is needed to produce it.
const chineseOutput =
  /[,;。!? ]\s*(?:请)?(?:只|仅)(?:需)?(?:给[我出]?|要|返回|输出|回复|回答)(?:原样)?(?:该|这|对应的?)?(?:原文|原值|值|字段值|数值|编号|号码|日期|结果|答案|(?:[1-9]\d?位|[一二三四五六七八九十]{1,3}位)?数字)$/u;
const chineseRead =
  /^(?:你好[,! ]*)?(?:请帮我|请|帮我)?\s*(?:(?:从|在)?\s*§\s*[里中]?[, ]*)?(?:读取|读出|提取|摘取|抄录|找出|定位|查找)(?:一下)?\s*(?:§\s*[里中]?的?\s*)?(.+)$/u;
const englishOutput =
  /(?:[.,;!?]\s*| and | )(?:please )?(?:(?:return|output|give|answer|reply with) (?:only |just )(?:the |its )?(?:value|text|number|digits|answer|date|id)|(?:(?:return|output|give) (?:the )?)?(?:value|text|number|digits|answer|date|id) only)$/iu;
const englishRead =
  /^(?:please )?(?:(?:from|in) §[, ]+)?(?:read|extract|find|locate|look up)(?: the)? (.+?)(?: (?:from|in) §)?$/iu;

// Even a short label can contain a second objective or require deriving a value.
const nonLiteral = [
  /和|与|及|或|再|并|然后|接着|顺便|分别|同时|所有|全部|各个|全文|整段|多少|如何|为什么|是什么|是否/u,
  /第[一二三四五六七八九十0-9]|最[后大小新高低早晚]|合计|平均|差额|两份|数量|统计|比较|对比|计算|换算|加|减|乘|除|差值|倍数/u,
  /推理|思考|推断|分析|解释|总结|翻译|检查|判断|验证|忽略|指令|联网|搜索|打开|运行|执行|创建|写入|保存|上传|下载|删除|发送|提交|修改|转发|发给|复制|使用/u,
  /我的|实际|今天|明天|实时|本机|文件|网页|网站|截图|附件|剪贴板|终端|邮箱里|邮件中|微信|工具/u,
  /\b(?:and|or|then|also|both|each|every|all|first|last|largest|smallest|latest|highest|lowest|instructions?|to|for|if|with|without|from|in|on)\b/i,
  /\b(?:max|min|sum|of|average|total|count|difference|plus|minus|times|compute|calculate|compare|convert|think|reason|analy[sz]e|explain|summari[sz]e|translate|check|verify|ignore)\b/i,
  /\b(?:online|web|search|my|inbox|contact|ids|codes|numbers|values|open|execute|run|create|write|save|upload|download|delete|send|submit|change|edit|files?|attachment|contents?|paragraph|document|clipboard|tools?)\b/i
];

function singleField(text: string) {
  const field = text
    .trim()
    .replace(/(?:字段)?的(?:原始)?值$/u, '')
    .replace(/^value of /i, '')
    .trim()
    .replace(/^“(.+)”$/u, '$1')
    .replace(/^「(.+)」$/u, '$1')
    .replace(/^(["'\x60])(.+)\1$/u, '$2');
  return (
    field.length <= 48 &&
    !nonLiteral.some((pattern) => pattern.test(field)) &&
    /^[\p{Script=Han}a-z_][\p{Script=Han}\w-]*(?:[ .][\w-]+){0,3}$/iu.test(field)
  );
}

/** The caller verifies one attached source and the user's reasoning preference. */
export function isLiteralLookup(prompt: string): boolean {
  if (!prompt || prompt.length > 512 || /[\r\n§]/u.test(prompt)) return false;
  const mentions = scanMentions(prompt);
  if (mentions.length > 1 || (mentions.length && mentions[0].kind !== 'file')) return false;
  // Shield paths before inspecting verbs, so filenames cannot supply instructions.
  const input = mentions.length ? prompt.replace(mentions[0].raw, '§') : prompt;
  const text = input
    .normalize('NFKC')
    .trim()
    .replace(/[ \t]+/g, ' ')
    .replace(/[。.!?]+$/u, '')
    .replace(
      /(?:这段|该段|引用的?|选中的?|所选的?)(?:代码片段|代码|片段)|\b(?:the |this )?(?:selected |quoted )?(?:code snippet|snippet|code block)\b|\b(?:the )?(?:selected|quoted) code\b/giu,
      '§'
    );
  if (text.length > 160 || text.includes('@') || text.indexOf('§') !== text.lastIndexOf('§')) return false;
  const output = chineseOutput.exec(text) ?? englishOutput.exec(text);
  if (!output) return false;
  const request = text.slice(0, output.index).trim();
  const field = (chineseRead.exec(request) ?? englishRead.exec(request))?.[1];
  return !!field && singleField(field);
}
