import { randomUUID } from 'node:crypto';
import type { RequirementResult, ToolCallEntry } from '../../shared/types';
import { pageObservation } from '../drivers/tabHandoff';
import type { TabCommand, TabResult } from './tabFieldReview';

interface PageLookup {
  labels: string[];
  row?: { entity: string; key: string };
}

const page =
  /^(?:(?:当前|这个|该|本|已授权|已接管)的?)*(?:网页|页面|标签页|表格|这页)(?:上|里|中)?(?:显示的|的)?\s*/u;
const request =
  /^(?:请问|请|帮我|麻烦你|只读|只看|只需|查看|读取|提取|查询|查一下|看一下|看看|告诉我|返回|显示|找出|核对|从|在|读)\s*/u;
const afterPage = /^(?:[,，]\s*)?(?:请|并)?(?:告诉我|查看|读取|提取|查一下|看一下|核对|找出)\s*/u;
const otherTask =
  /提交|发送|点击|登录|登陆|导出|下载|上传|保存|写入|填写|填入|修改|打开|删除|勾选|选择|复制|文件|总结|分析|比较|解释|截图|汇总|然后|再把|如何操作|生成|制作|标记|创建|整理|翻译|密码|验证码|密钥|口令|令牌|\b(?:submit|send|click|login|log in|export|download|upload|save|write|file|fill|edit|open|delete|select|copy|summarize|explain|compare|then|create|generate|mark|translate|password|secret|token|otp|api key)\b/iu;
const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

// Require an explicit page or row reference. Do not turn a larger task into a
// completed lookup simply because it also mentions a field.
export function parseTabLookup(prompt: string): PageLookup | undefined {
  if (prompt.length > 300 || /[\r\n]/.test(prompt)) return;
  let text = prompt
    .normalize('NFC')
    .trim()
    .replace(/[。？！?.!]$/, '')
    .trim()
    .replace(/[,，。]\s*(?:请)?(?:不要|无需|别)(?:点击|提交|操作|修改)(?:任何内容|任何按钮|表单)?$/, '')
    .replace(/,\s*(?:do not|don't) (?:click|submit|change)(?: anything)?$/i, '');
  if (otherTask.test(text)) return;
  const english =
    /^(?:please\s+)?(?:read|check|look up|tell me|what (?:is|are))\s+(?:the\s+)?(?:current |this )?(?:tab|page)\b(?:\s+and)?[,\s]+(?:tell me\s+|show me\s+|read\s+)?(?:the\s+)?(.+)$/i.exec(
      text
    ) ??
    /^(?:please\s+)?(?:read|check|look up|tell me|what (?:is|are))\s+(?:the\s+)?(.+?)\s+(?:on|in) (?:the current|this|the) (?:tab|page)$/i.exec(
      text
    );
  let row: PageLookup['row'];
  if (english) {
    text = english[1];
  } else {
    const original = text;
    while (request.test(text)) text = text.replace(request, '');
    const hasPage = page.test(text);
    const hasRequest = text !== original;
    if (hasPage) {
      // Once the page is identified, words such as 显示 and 在 can start
      // a field name. Never repeatedly strip them from the requested label.
      text = text.replace(page, '');
      const verb = afterPage.exec(text);
      if (verb && (verb[0].match(/^[,，]/) || !hasRequest)) text = text.slice(verb[0].length);
      else text = text.replace(/^[,，]\s*/, '');
      if (
        !hasRequest &&
        !verb &&
        !/[?？]$/.test(prompt.trim()) &&
        !/(?:多少|什么|如何|怎么样)(?:呢|啊)?$/.test(text)
      )
        return;
    }
    const targeted = /^(\p{Script=Han}{1,12})\s*([a-z0-9][a-z0-9_.-]{0,63})\s*的\s*(.+)$/iu.exec(text);
    if (targeted && /\d/.test(targeted[2])) {
      row = { entity: targeted[1], key: targeted[2] };
      text = targeted[3];
    }
    const question = /(?:分别)?(?:是多少|是什么|是啥|怎么样|如何|为多少|多少|是什么情况)(?:呢|啊)?$/u;
    if (!hasPage && (!row || (!hasRequest && !question.test(text)))) return;
    text = text.replace(question, '');
  }
  const labels = text
    .split(/\s*(?:[、,，]|和|(?<!参)与|以及|\s+and\s+)\s*/i)
    .map((label) => label.trim().replace(/^["「“]|["」”]$/g, ''));
  if (
    labels.length > 8 ||
    labels.slice(1).some((label) => /^(?:并|再|同时|然后|然后再|接着)/.test(label)) ||
    new Set(labels.map(normalize)).size !== labels.length ||
    labels.some((label) => !/^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u.test(label))
  )
    return;
  return { labels, row };
}

function parseRow(line: string) {
  const cells = [];
  for (const segment of line.split(' | ')) {
    const pair = /^([^:：]{1,80})[:：]\s*(.+)$/.exec(segment);
    if (!pair) return [];
    cells.push({ name: normalize(pair[1]), value: pair[2].trim(), segment });
  }
  return cells;
}

function simpleValue(label: string, value: string) {
  // Do not quote a second inline field, instructions, or active Markdown
  // together with a value. Allow clock times and thousands separators.
  if (
    !value ||
    value.length > 160 ||
    /[<>`\[\]|：，；;。!?！？]|:(?!\d)|,(?!\d{3}\b)|忽略.*(?:要求|指令)|点击|密码|验证码|ignore .*instructions|click here/i.test(
      value
    )
  )
    return false;
  if (/(?:编号|代码|号码|单号|序列号|发货码|号|\b(?:code|id|number))$/i.test(label)) {
    return /^[\p{L}\p{N}_.\/-]+$/u.test(value);
  }
  return true;
}

function review(lookup: PageLookup, lines: string[], origin: string) {
  const { row } = lookup;
  const keys = new Set(row ? ['', '号', '编号', 'id', ' id'].map((suffix) => row.entity + suffix) : []);
  const rows = lines
    .map(parseRow)
    .filter((cells) => !row || cells.some(({ name, value }) => keys.has(name) && value === row.key));
  const values: string[] = [];
  const checks = lookup.labels.map((label): RequirementResult => {
    const target = normalize(label);
    const answers = new Map<string, string>();
    let ambiguous = Boolean(row && rows.length > 1);
    for (const cells of rows) {
      const matches = cells.filter((item) => item.name === target);
      const identifiers = cells.filter((item) => keys.has(item.name));
      if (matches.length > 1 || (row && identifiers.length !== 1)) {
        ambiguous = true;
        break;
      }
      const [cell] = matches;
      if (!cell) continue;
      const source = cells
        .filter((item) => item === cell || item === identifiers[0])
        .map(({ segment }) => segment)
        .join(' | ');
      answers.set(cell.value, source);
    }
    const name = row ? row.key + ' 的' + label : label;
    const check = { label: '核对「' + name + '」', passed: false };
    if (answers.size > 1 || ambiguous) return { ...check, detail: '存在多个结果，请指定唯一记录。' };
    const [entry] = answers;
    if (!entry) return { ...check, detail: '正文中未找到对应的字段和数值。' };
    const [value, text] = entry;
    if (!simpleValue(label, value)) {
      return { ...check, detail: '该值无法作为简短的网页字段安全显示。' };
    }
    values.push(name + '：' + value);
    return { ...check, passed: true, pageSource: { origin, text } };
  });
  const missing = checks.filter((check) => !check.passed).map((check) => check.label.slice(2));
  const reason = missing.length ? '未能唯一核实' + missing.join('、') + '。请确认页面上的字段名和记录。' : '';
  return { checks, content: [...values, reason].filter(Boolean).join('\n\n'), reason, login: false };
}

export async function readTabPage(
  lookup: PageLookup,
  origin: string,
  run: (command: TabCommand) => Promise<TabResult>,
  signal: AbortSignal,
  start: (call: ToolCallEntry, checking: boolean) => void
) {
  const fail = (reason: string, login = false) => ({ reason, content: reason, login, checks: [] });
  let first: ReturnType<typeof pageObservation>;
  const changed = '无法复核网页内容。请确认原标签页、账号和页面内容未改变，然后继续。';
  for (const checking of [false, true]) {
    signal.throwIfAborted();
    const action = 'snapshot';
    const call: ToolCallEntry = {
      id: randomUUID(),
      name: 'browser_control',
      args: { action, readOnly: true },
      status: 'running'
    };
    start(call, checking);
    const began = Date.now();
    let result;
    try {
      // The observation handle must never be included in a logged tool call.
      result = await run({ action, readOnly: true, ...(first && { readId: first.readId }) });
    } catch {
      signal.throwIfAborted();
      call.status = 'error';
      call.result = '原标签页连接中断。请回到原标签页确认授权后继续。';
      return fail(call.result);
    } finally {
      call.durationMs = Date.now() - began;
    }
    signal.throwIfAborted();
    const current = pageObservation(result, first?.readId);
    if (!current || (first && current.text !== first.text)) {
      call.status = 'error';
      call.result = result.login
        ? '请在授权的原标签页完成登录或验证，然后从检查点继续。'
        : result.upgradeRequired
          ? '请更新并重新加载 PetPilot 标签页接管扩展 1.4.0，再授权当前页。'
          : checking
            ? changed
            : '无法核实页面正文。请确认授权并缩小页面结果范围后继续。';
      return fail(call.result, result.login);
    }
    call.status = 'done';
    if (first) {
      call.result = '两次读取的可见正文一致。';
      call.verification = 'readback';
      return review(lookup, current.readLines, origin);
    }
    call.result = '已读取授权标签页的可见正文。';
    first = current;
  }
  return fail(changed);
}
