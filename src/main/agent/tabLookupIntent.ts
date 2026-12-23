import type { AgentSession } from '../../shared/types';

/** In-memory only. The digest lets us recheck identifiers the user did not ask to see. */
export interface FieldAnchor {
  /** Table header set, independent of column order. Absent for a detail view. */
  schema?: string;
  columns: string[];
  digest: string;
  citedColumn?: string;
}

type Filter = { label: string; value: string };
export type LookupScope =
  | { kind: 'fields'; sourceId?: string; anchor?: FieldAnchor }
  | { kind: 'records'; entity: string; keys: string[]; sourceId?: string; schema?: string }
  | { kind: 'list'; filter?: Filter };

export interface PageLookup {
  labels: string[];
  scope: LookupScope;
}

export type PageRequest = (PageLookup & { followId?: string }) | { clarification: string };

const page =
  /^(?:(?:当前|这个|该|本|已授权|已接管)的?)*(?:网页|页面|标签页|表格|这页)(?:上|里|中)?(?:显示的|的)?\s*/u;
const request =
  /^(?:请问|请|帮我|麻烦你|只读|只看|只需|列出|列一下|列举|查看|读取|提取|查询|查一下|看一下|看看|告诉我|返回|显示|找出|核对|从|在|读)\s*/u;
const afterPage = /^(?:[,，]\s*)?(?:请|并)?(?:告诉我|列出|列一下|查看|读取|提取|查一下|看一下|核对|找出)\s*/u;
const otherTask =
  /提交|发送|点击|登录|登陆|导出|下载|上传|保存|写入|填写|填入|修改|打开|删除|勾选|选择|复制|文件|总结|分析|比较|解释|截图|汇总|排序|合计|然后|再把|如何操作|生成|制作|标记|创建|整理|翻译|密码|验证码|密钥|口令|令牌|\b(?:submit|send|click|login|log in|export|download|upload|save|write|file|fill|edit|open|delete|select|copy|summarize|explain|compare|sort|sum|then|create|generate|mark|translate|password|secret|token|otp|api key)\b/iu;
export const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

function cleanPrompt(prompt: string) {
  if (prompt.length > 300 || /[\r\n]/.test(prompt)) return;
  const text = prompt
    .normalize('NFC')
    .trim()
    .replace(/[。？！?.!]$/, '')
    .trim()
    .replace(/[,，。]\s*(?:请)?(?:不要|无需|别)(?:点击|提交|操作|修改)(?:任何内容|任何按钮|表单)?$/, '')
    .replace(/,\s*(?:do not|don't) (?:click|submit|change)(?: anything)?$/i, '');
  if (otherTask.test(text)) return;
  return text;
}

const question = /(?:分别)?(?:是多少|是什么|是啥|怎么样|如何|为多少|多少|是什么情况)(?:呢|啊)?$/u;
const separator = /\s*(?:[、,，]|和|(?<!参)与|以及|\s+and\s+)\s*/i;
const isLabel = (name: string) => /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,47}$/u.test(name);
export const isKey = (key: string) => /^\w[\w.-]{0,63}$/.test(key) && /\d/.test(key);
function fields(text: string, scope: LookupScope): PageLookup | undefined {
  const labels = text.split(separator).map((item) => item.trim().replace(/^["「“]|["」”]$/g, ''));
  if (
    labels.length > 8 ||
    labels.slice(1).some((label) => /^(?:并|再|同时|然后|接着)/.test(label)) ||
    new Set(labels.map(normalize)).size !== labels.length ||
    labels.some((label) => !isLabel(label))
  )
    return;
  return { labels, scope };
}

function records(text: string): PageLookup | undefined {
  const target = /^(\p{Script=Han}{1,12})\s*([a-z0-9][^的]{0,190})的\s*(.+)$/iu.exec(text);
  if (!target) return;
  const [, entity, identifiers, columns] = target;
  const keys = identifiers
    .trim()
    .split(separator)
    .map((key) => (key.startsWith(entity) ? key.slice(entity.length).trim() : key));
  if (keys.length > 12 || !keys.every(isKey) || new Set(keys).size !== keys.length) return;
  return fields(columns, { kind: 'records', entity, keys });
}

function list(columns: string, label?: string, value?: string): PageLookup | undefined {
  if (!label || !value) return fields(columns, { kind: 'list' });
  label = label.trim();
  value = value.trim().replace(/^["「“]|["」”]$/g, '');
  if (!isLabel(label) || !/^[\p{L}\p{N} _.-]{1,64}$/u.test(value)) return;
  return fields(columns, { kind: 'list', filter: { label, value } });
}

// Only a page, a table, or explicit record keys can introduce a fresh request.
export function parseTabLookup(prompt: string): PageLookup | undefined {
  let text = cleanPrompt(prompt);
  if (!text) return;
  const englishList =
    /^(?:please\s+)?(?:list|show)\s+(?:the\s+)?(.+?)\s+(?:from|in|on)\s+(?:the current|this|the) table(?: where (.+?) (?:is|equals|=) (.+))?$/i.exec(
      text
    );
  if (englishList) return list(englishList[1], englishList[2], englishList[3]);
  const english =
    /^(?:please\s+)?(?:read|check|look up|tell me|what (?:is|are))\s+(?:the\s+)?(?:current |this )?(?:tab|page)\b(?:\s+and)?[,\s]+(?:tell me\s+|show me\s+|read\s+)?(?:the\s+)?(.+)$/i.exec(
      text
    ) ??
    /^(?:please\s+)?(?:read|check|look up|tell me|what (?:is|are))\s+(?:the\s+)?(.+?)\s+(?:on|in) (?:the current|this|the) (?:tab|page)$/i.exec(
      text
    );
  if (english) return fields(english[1], { kind: 'fields' });
  const original = text;
  while (request.test(text)) text = text.replace(request, '');
  const hasPage = page.test(text);
  const hasRequest = text !== original;
  const isQuestion = question.test(text) || /[?？]$/.test(prompt.trim());
  if (!hasPage) return hasRequest || isQuestion ? records(text.replace(question, '')) : undefined;

  // Do not strip verbs from field names such as 显示名称 or 在线状态.
  text = text.replace(page, '');
  const verb = afterPage.exec(text);
  if (verb && (/^[,，]/.test(verb[0]) || !hasRequest)) text = text.slice(verb[0].length);
  else text = text.replace(/^[,，]\s*/, '');
  if (!hasRequest && !verb && !isQuestion) return;
  const prefix = original.slice(0, original.length - text.length);
  text = text.replace(question, '');
  const target = records(text);
  if (target) return target;
  if (/列出|列一下|列举/.test(prefix)) {
    const condition = /^(.{1,48}?)(?:等于|为|是|=)(.{1,64})的(.+)$/u.exec(text);
    return condition ? list(condition[3], condition[1], condition[2]) : list(text);
  }
  return fields(text, { kind: 'fields' });
}

interface FollowContext extends PageLookup {
  messageId: string;
  origin: string;
  followId: string;
  expires: number;
}

const lost = '上次查询的页面或账号已无法确认。请在授权页重新指定记录和字段。';

export class TabPageConversation {
  // Never persist browser handles, document data or account information.
  private readonly recent = new Map<string, FollowContext>();

  resolve(session: AgentSession, origin: string, prompt: string, resume: boolean): PageRequest | undefined {
    const context = this.recent.get(session.id);
    this.recent.delete(session.id);
    const text = cleanPrompt(prompt);
    if (!text) return;
    if (resume) return parseTabLookup(prompt);
    const english = /^(?:(?:what|how) about|what is|and)\s+(its|their)\s+(.{1,110})$/iu.exec(text);
    if (!english && !/^(?:那|再看|再查|还有|换成|换到|它|这些记录|这条|这笔|这单)/u.test(text)) {
      return parseTabLookup(prompt);
    }
    const next =
      english ??
      /^(?:那么|那|再看看|再看|再查|还有|换成|换到)?\s*(它们|它|这些记录|这条记录|这笔|这条|这单)?(?:的)?\s*(.{1,110}?)\s*(?:呢|是多少|是什么|怎么样|如何)$/u.exec(
        text
      );
    const last = session.messages.at(-1);
    if (!next || !last?.requirements?.some((item) => item.passed && item.pageSource))
      return parseTabLookup(prompt);
    if (
      !context ||
      last.inherited ||
      last.role !== 'assistant' ||
      last.id !== context.messageId ||
      context.origin !== origin ||
      context.expires <= Date.now()
    )
      return { clarification: lost };
    const { scope, labels, followId } = context;
    const [, reference, detail] = next;
    if (scope.kind === 'records') {
      const parts = detail.split('的');
      const id = parts[0].trim();
      const key = id.startsWith(scope.entity) ? id.slice(scope.entity.length).trim() : id;
      if (isKey(key) && parts.length <= 2) {
        const target = { ...scope, keys: [key] };
        const request = parts.length === 1 ? { scope: target, labels } : fields(parts[1], target);
        if (request) return { ...request, followId };
      }
    }
    const plural = reference === '它们' || reference === '这些记录' || reference?.toLowerCase() === 'their';
    if (scope.kind === 'list')
      return { clarification: '表格里的记录可能变化。请指定编号或重新给出筛选条件。' };
    const multiple = scope.kind === 'records' && scope.keys.length > 1;
    if (multiple && !plural)
      return { clarification: '上次查询包含多条记录。请指定编号，或明确要查询这些记录的哪些字段。' };
    const query = fields(detail, scope);
    if (!query || /[的?？]/.test(detail)) return;
    return { ...query, followId };
  }

  remember(sessionId: string, messageId: string, origin: string, query: PageLookup, followId: string) {
    for (const [id, previous] of this.recent) if (previous.expires <= Date.now()) this.recent.delete(id);
    this.recent.set(sessionId, {
      messageId,
      origin,
      scope: query.scope,
      labels: query.labels,
      followId,
      expires: Date.now() + 600000
    });
  }
}
