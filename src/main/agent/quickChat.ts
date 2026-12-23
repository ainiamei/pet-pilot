import { checkQuestion } from '../../shared/checkFollowUp';
import { formatMention, scanMentions, type MentionPin } from '../../shared/contextMention';
import type { TurnQuote } from '../../shared/sourceQuote';
import { isLiteralLookup } from './literalLookup';
import { parseOrderedLookup, type OrderedLookup } from './orderedLookup';

interface LookupInput {
  prompt: string;
  mentionPin?: MentionPin;
  sourceQuotes?: TurnQuote[];
}

/** A directly typed reference is resolved before inference. Queued turns must already have a pin. */
export function isLiteralQuestion(input: LookupInput, resolveTyped = false) {
  const { prompt, mentionPin, sourceQuotes } = input;
  if (!sourceQuotes?.length && !mentionPin && !resolveTyped) return false;
  if (!isLiteralLookup(prompt)) return false;
  if (sourceQuotes?.length) return sourceQuotes.length === 1 && !mentionPin && !prompt.includes('@');
  return Boolean(singleFile(input, resolveTyped));
}

function singleFile({ prompt, mentionPin }: LookupInput, resolveTyped: boolean) {
  const [file, second] = scanMentions(prompt);
  if (!file || second || file.kind !== 'file' || !/^@file:/i.test(file.raw)) return;
  if (!mentionPin) return resolveTyped ? file : undefined;
  const target = file.target.replace(/\\/g, '/').replace(/^\.\//, '');
  return mentionPin.tokens.length === 1 && mentionPin.tokens[0] === formatMention('file', target)
    ? file
    : undefined;
}

/** Only a read of supplied material with an explicit output format can omit tools. */
export function delimitedImageLookup(
  input: LookupInput & { attachments?: string[] },
  resolveTyped = false
): { ordered?: OrderedLookup } | undefined {
  const { prompt, attachments, mentionPin } = input;
  if (
    input.sourceQuotes?.length ||
    (!mentionPin && !resolveTyped) ||
    attachments?.length !== 1 ||
    !/\.(?:png|jpe?g|webp|gif)$/i.test(attachments[0]) ||
    prompt.length > 320
  )
    return;
  const file = singleFile(input, resolveTyped);
  if (!file) return;
  const request = prompt.replace(file.raw, '§').trim();
  const ordered = parseOrderedLookup(request);
  if (ordered) return { ordered };
  if (!/^(?:请)?(?:读取|提取|抄录|读出|识别)|^(?:please )?(?:read|extract|transcribe)\b/i.test(request))
    return;
  if (!/截图|图像|图片|\b(?:screenshot|image|picture)\b/i.test(request)) return;
  if (!/编号|数字|代码|文本|号码|文字|字符|\b(?:codes?|numbers?|digits?|text|ids?)\b/i.test(request)) return;
  if (
    /写|上传|编辑|改|创建|保存|发送|发给|删除|下载|发布|导出|生成|新建|调用|交付|统计|排序|对比|翻译|搜索|联网|粘贴|复制|解释|分析|计算|判断|执行|网页|打开|转换|验证|提交|编译|运行|比较|整理|另外|然后|[\r\n@]|\b(?:and then|also|write|update|post|download|upload|convert|search|browse|sort|count|export|send|publish|save|compare|edit|calculate|open|create|delete|copy|paste|explain|run|verify|execute)\b/i.test(
      request
    )
  )
    return;
  return /(?:用|以)(?:空格|逗号|换行符?|分号|制表符)(?:来)?(?:隔开|分隔|分开|连接)[。.!！ ]*$|\b(?:space|comma|tab|newline)[ -](?:separated|delimited)\b/i.test(
    request
  )
    ? {}
    : undefined;
}

const liveContext =
  /\b(?:today|latest|current|yesterday|tomorrow|this week|my files?|my screen|our repo|search|install|download|upload|execute|send|open|delete|weather|stock price|error code|not working|failed to)\b|今天|今日|昨天|明天|最新|实时|当前|刚才|现在|今年|这周|下周|这次|那次|这张|这份|这段|上述|截图|附件|文件|知识库|我的|本机|桌面|天气|股价|股市|新闻|联网|搜索|查找|打开|安装|下载|上传|发送|运行|创建|写入|操作|记住|提醒|报错|出错|连不上|打不开|不生效|卡住|异常|删除|提交|导出|验证/i;
const greeting =
  /^(?:你好(?:呀|啊|吗)?|您好|哈[啰喽]|嗨|早上好|下午好|晚上好|早安|午安|晚安|谢谢(?:你|啦)?|多谢|感谢|不客气|拜拜|再见|hi|hello|hey|good (?:morning|afternoon|evening|night)|thank(?:s| you)|bye|goodbye)$/i;
const identityQuestion =
  /^(?:(?:请问|你好|您好|哈[啰喽]|嗨)[，,、\s]*)?(?:(?:你(?:是|叫|究竟是|到底是)(?:谁|什么(?:名字|模型|助手|ai|人工智能)?)|介绍一下(?:你)?自己|自我介绍(?:一下)?|你(?:能|可以|会)(?:帮我)?(?:做|干)(?:什么|啥|哪些事?)|你有什么(?:功能|能力|本领)|你是干(?:嘛|啥|什么)的)(?:呀|啊|呢|吗|嘛|哦|噢|啦)?|who are you|what(?:'s| is) your name|what model are you|introduce yourself|tell me about yourself|what can you do)$/iu;
const smallTalk =
  /^(?:(?:在吗|在不在|还在吗|你还在吗|干嘛呢|忙吗|吃饭了吗|好的|好吧|明白|知道了|收到|辛苦了|太棒了|厉害|没问题|(?:请|给我)?讲个笑话)(?:呀|啊|呢|哦|噢|啦)?|ok|okay|got it|how are you|are you there|tell me a joke)$/iu;
const arithmetic =
  /^(?:(?:请)?(?:算一下|计算|告诉我)\s*)?-?\d+(?:\.\d+)?\s*(?:[+−×÷*\-]|加|减|乘(?:以)?|除以)\s*-?\d+(?:\.\d+)?\s*(?:等于多少|是多少|等于几|是几|=)?$/u;
const definition =
  /^(?:(?:什么是|(?:请|帮我)?(?:(?:用[\p{L}\p{N}]{1,10}|通俗|简单|简要|白话|简短)地?){0,2}解释(?:一下)?(?:什么是)?)\s*[\p{L}\p{N} .()_-]{1,70}|[\p{L}\p{N} .()_-]{1,70}\s*(?:是什么意思|是什么|是谁)|(?:who|what) (?:is|are)\s+[\p{L}\p{N} .()_-]{1,70})$/iu;
const explanation =
  /^(?:为什么\s*[\p{L}\p{N} .()_-]{2,70}|why (?:does|do|is|are) [\p{L}\p{N} .()_-]{2,70}|how (?:does|do) [\p{L}\p{N} .()_-]{2,60} work)$/iu;
const comparison =
  /^(?:[\p{L}\p{N} .()_-]{1,40}\s*(?:和|与|跟)\s*[\p{L}\p{N} .()_-]{1,40}\s*(?:有什么区别|的区别是什么)|what(?:'s| is) the difference between [\p{L}\p{N} .()_-]{1,40} and [\p{L}\p{N} .()_-]{1,40})$/iu;
const shortTranslation =
  /^(?:(?:请|帮我)?(?:把)?["'「『]?[\p{L}\p{N} ,.'-]{1,60}["'」』]?\s*(?:翻译成|译成|用)(?:中文|英文|英语|日语|法语|德语|韩语)(?:怎么说|是什么)?|[\p{L}\p{N} '-]{1,40}\s*(?:用英文|用中文|用英语|用日语)(?:怎么说|是什么)|translate\s+["']?[\p{L}\p{N} ,.'-]{1,60}["']?\s+(?:to|into)\s+[a-z]{2,15})$/iu;

const deepOrLookupChatSignal =
  /读取|提取|抄录|识别|分析|排查|重构|架构|死锁|安全审计|深度思考|彻底分析|对比方案|设计方案|证明|推导|解释一下|代码|函数|脚本|算法|公式|表格|物料|编号|\b(?:read|extract|analy[sz]e|debug|refactor|architect|prove|derive|ultrathink|megathink|think\s+hard|algorithm|code|explain)\b/iu;

const quoteNeedsTools =
  /[\r\n@]|https?:|(?:然后|接着|并且|并帮|再帮|顺便|我的|实际|联网|搜索|仓库|项目里|当前页面|浏览器里|打开|上传|改写|修改|修复|重构|重跑|再跑|重试|改成|执行|运行|部署|写入|导出|提交|安装|发送|发给|收件箱|最近的邮件|保存|写到|存到|新建|创建|下载|点击|粘贴|转发|发布|删除|添加|更新)|\b(?:my|then|open|fetch|search|run|install|write|edit|fix|rerun|retry|apply|patch|modify|refactor|deploy|send|commit|upload|inbox|repo|save|create|post|update|delete|paste|export|publish)\b/iu;

/** A self-contained question about quoted terminal output can leave a failed task paused. */
export function terminalQuestion(input: LookupInput & { attachments?: string[] }) {
  const { sourceQuotes, prompt } = input;
  if (
    input.attachments?.length ||
    input.mentionPin ||
    !sourceQuotes?.length ||
    !sourceQuotes.every((quote) => 'kind' in quote && quote.kind === 'terminal')
  )
    return;
  const text = prompt
    .trim()
    .normalize('NFKC')
    .replace(/[。.!? ]+$/u, '');
  if (!text || text.length > 300) return;
  if (
    sourceQuotes.length === 1 ||
    sourceQuotes.every((q) => 'kind' in q && q.kind === 'terminal' && q.followUp)
  ) {
    const check = checkQuestion(prompt);
    if (check) return check;
  }
  if (sourceQuotes.length === 1) {
    const status =
      /^(?:请问|请告诉我|帮我看一下)?(?:这(?:一)?(?:次|条|个))?(?:命令|测试|运行|检查|脚本|构建)?(?:执行|运行)?(?:的)?(?:退出码|返回码)(?:是)?(?:多少|什么|几)?$/u;
    if (status.test(text)) return 'exit';
    if (
      /^(?:请问|帮我看一下)?(?:这(?:一)?(?:次|条|个))?(?:命令|测试|运行|检查|脚本|构建)?(?:执行|运行)?(?:成功|通过|失败|结束|停止|取消)(?:了)?(?:吗|没有|没)$/u.test(
        text
      )
    )
      return 'status';
    if (/^(?:what(?:'s| is| was) )?(?:(?:the|its) )?exit code$/iu.test(text)) return 'exit';
    if (
      /^did (?:this|it|(?:the|this) (?:command|test|build|script)) (?:succeed|fail|pass|finish|stop)$/iu.test(
        text
      )
    )
      return 'status';
  }
  if (isQuoteQuestion(text)) return 'explain';
  const explanation = text
    .replace(
      /(?:[，, ]*(?:不要|不用|无需|别)(?:再)?(?:重跑|运行|执行|修改(?:代码)?|修复|改动(?:文件)?))+$|,? (?:do not|don't) (?:rerun|run|edit|fix)(?: it| anything)?$/iu,
      ''
    )
    .replace(/^(?:请)?(?:只|仅)(?:需要)?/u, '')
    // Asking how to fix an error asks for guidance. A second verb such as
    // "then apply the fix" stays visible to the tool-routing guard below.
    .replace(/(?:怎么|如何)(?:修复|解决)|\bhow (?:do I|can I|to) fix\b/iu, '如何处理')
    .replace(/(?:运行|执行)(?:为什么|为何)?失败/u, '失败');
  if (quoteNeedsTools.test(explanation) || /帮我改|解决掉|\bchange\b/iu.test(explanation)) return;
  const terminal =
    /报错|终端|错误|失败|异常|输出|日志|退出码|返回码|堆栈|栈追踪|\b(?:error|failure|failed|fail|terminal|output|log|traceback|stack trace|exception|exit code)s?\b/iu;
  const question =
    /解释|分析|总结|说明|为什么|为何|怎么|如何|哪里|什么|原因|含义|什么意思|建议|\b(?:explain|why|what|how|summarize|analy[sz]e|diagnose)\b/iu;
  if (terminal.test(explanation) && question.test(explanation)) return 'explain';
}

/** Domain words in a request to explain a selection are not requests to open personal accounts. */
export function isQuoteQuestion(prompt: string): boolean {
  const text = prompt.trim().normalize('NFKC');
  if (!text || text.length > 300 || quoteNeedsTools.test(text)) return false;
  if (
    /^(?:(?:请|帮我|请帮我)?(?:详细|简单|简要|逐句|逐行)?(?:解释|总结|分析|讲解|翻译|举例说明)(?:一下)?(?:这(?:一)?(?:段|句话|句|部分|一点))?(?:是什么意思|的含义|到中文|成中文|成英文)?|(?:这是什么意思|什么意思|为什么|能举个例子吗)|(?:please )?(?:explain|summarize|translate|clarify)(?: (?:this|it))?)[。!?. ]*$/iu.test(
      text
    )
  )
    return true;
  const selection =
    /(?:这(?:一)?段|这些|引用的?|选中的?|所选的?|摘录的?)(?:代码|函数|片段|逻辑|方法|内容|话|文字|回复|提问)|(?:这(?:一)?(?:句话|句|一点|部分))|\b(?:this|these|selected|quoted)\s+(?:code|lines?|snippet|function|passage|quote|text|reply|paragraph|sentence)\b/iu;
  const analysis =
    /(?:解释|分析|讲解|说明|总结|列出|看看|看一下|含义|意思|翻译|举例|什么|怎么|如何|为何|作用|问题|区别)|\b(?:explain|summarize|what|how|why|compare|translate|clarify|analy[zs]e)\b/iu;
  return selection.test(text) && analysis.test(text);
}

// Only route short, self-contained prompts automatically. The chat mode is available for other questions.
export function isOrdinaryChat(prompt: string, quoted = false): boolean {
  const text = prompt.trim().normalize('NFKC');
  if (quoted && quoteNeedsTools.test(text)) return false;
  if (quoted && isQuoteQuestion(text)) return true;
  if (!text || text.length > 180 || /[\r\n/\\`@]|https?:/i.test(text) || liveContext.test(text)) return false;
  const words = text
    .replace(/^(?:请)?(?:直接|简短)回答\s*[:：]\s*/, '')
    .replace(
      /^(?:(?:请)?用[\p{L}]{1,8}(?:回答|回复)|(?:please\s+)?(?:answer|reply|respond)\s+in\s+[a-z ]{1,25})\s*[:：]\s*/iu,
      ''
    )
    .replace(/[。.!?！？~～;；\s]*(?:请)?(?:只|仅)(?:回复|输出|回答)(?:数字|答案)[。.!?！？~～\s]*$/u, '')
    .replace(/[。.!?！？~～\s]+$/u, '');
  return (
    greeting.test(words) ||
    identityQuestion.test(words) ||
    smallTalk.test(words) ||
    arithmetic.test(words) ||
    definition.test(words) ||
    explanation.test(words) ||
    comparison.test(words) ||
    shortTranslation.test(words)
  );
}

/**
 * In explicit `chat` mode (with no attachments, quotes, or @mentions), short everyday
 * conversational prompts that do not request deep reasoning or literal extraction can
 * skip hidden chain-of-thought for instant replies.
 */
export function isFastChatEligible(prompt: string): boolean {
  const text = prompt.trim().normalize('NFKC');
  if (!text || text.length > 90) return false;
  if (/[\r\n/\\`@]|https?:/i.test(text)) return false;
  if (liveContext.test(text) || deepOrLookupChatSignal.test(text)) return false;
  return true;
}

/** A short explanation of supplied material can run while the desktop is occupied. */
export function isMentionQuestion(prompt: string) {
  if (prompt.length > 800) return false;
  const references = scanMentions(prompt);
  if (!references.length || references.some((item) => item.kind === 'skill')) return false;
  let request = prompt;
  for (const { raw } of references) request = request.replace(raw, '§');
  const text = request
    .trim()
    .normalize('NFKC')
    .replace(/[。！？.!?]+$/u, '')
    .trim();
  return /^(?:(?:请|帮我|请帮我)?(?:简单|简要|详细|逐行)?(?:解释|总结|概述|分析|比较|对比|讲解)(?:一下)?\s*(?:§[\s、,和与及]*)+(?:的)?(?:内容|实现|代码|作用|含义|区别|不同|改动|逻辑|变化|要点)?|(?:please )?(?:explain|summarize|compare|describe) (?:§(?:\s*(?:,|and)\s*|\s*))+?(?:in (?:english|chinese))?)$/iu.test(
    text
  );
}
