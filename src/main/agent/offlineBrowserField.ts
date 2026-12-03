// Only explicit, single-page requests for a labelled value bypass agent planning.
const chinese = /^(?:请\s*)?(?:使用\s+[\p{L}\p{N}_. ]{1,56}?\s+)?(?:打开|访问)\s+(https?:\/\/[^\s，。]+)[\s，,]+(?:并\s*)?(?:读取|提取|查看)\s*(?:页面上显示的|页面上的|页面中的|网页上的|网页中的)?\s*([\p{L}\p{N} "_「」“”'-]{1,64})[，,。]\s*(?:仅|只)(?:回复|返回|输出)(?:该|这个|此)?(?:代码|值|数值|编号|号码|名称|状态|字段内容)[。.]?\s*(?:(?:仅|只)访问(?:这|该)(?:一|个)?(?:测试)?(?:网址|网页|页面)[。.]?)?$/iu;
const english = /^(?:please\s+)?(?:open|visit)\s+(https?:\/\/[^\s,]+)[\s,]+(?:and\s+)?(?:read|extract)\s+(?:the\s+)?(?:value\s+(?:of|for)\s+)?([\p{L}\p{N} "_'-]{1,64}?)(?:\s+(?:displayed\s+)?on\s+(?:the|that)\s+page)?[.,]\s*(?:return|reply with|output)\s+only\s+(?:the|that)\s+(?:value|code|number|name|status)[.!]?$/iu;

export function offlineBrowserField(prompt: string) {
  const text = prompt.trim();
  if (text.length > 500) return;
  const fields = chinese.exec(text) ?? english.exec(text);
  if (!fields) return;
  const label = fields[2].trim().replace(/^["'「“]|["'」”]$/g, '');
  if (!label || /https?:|登录|提交|点击|发送|删除|执行|\b(?:click|submit|send|delete|execute|login|log in)\b/i.test(label)) return;
  try {
    const url = new URL(fields[1]);
    if (url.username || url.password) return;
    return { url: url.href, label };
  } catch {
    return;
  }
}

export function readLabelledPageValue(lines: string[], label: string): string | undefined {
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const expected = normalize(label).toLowerCase();
  const values = new Set<string>();
  for (const line of lines) {
    const match = /^([^:：]{1,80})[:：]\s*(.+)$/.exec(line);
    if (!match || normalize(match[1]).toLowerCase() !== expected) continue;
    const value = normalize(match[2]);
    if (!value || value.length > 160) return;
    if (/代码|编号|号码|\b(?:code|id|number)\b/i.test(expected) && !/^[\p{L}\p{N}_.\-/]+$/u.test(value)) return;
    values.add(value);
  }
  return values.size === 1 ? values.values().next().value : undefined;
}
