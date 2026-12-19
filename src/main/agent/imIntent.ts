import path from 'node:path';
import type { ImDispatchRecord, ImRequirement, ImSendTarget } from '../../shared/imDispatch';
import type { MemoryItem } from '../../shared/types';
import { IM_APP_LABELS, resolveContactAlias, type SupportedImApp } from './contactAlias';

const channel = /企业微信|企微|微信|飞书|钉钉|\b(?:wecom|wxwork|wechat|feishu|lark|dingtalk)\b/iu;
const quoted = /「[^」]*」|“[^”]*”|『[^』]*』|"[^"]*"/gu;
const fileName =
  /(?:^|[\s「“"'：:])([^\s「」“”"',，。；;!?！？]+\.[a-z0-9]{1,10})(?=$|[\s」”"',，。；;!?！？])/iu;

// A channel mentioned inside the message is never a routing instruction.
export function imChannel(text: string): SupportedImApp | undefined {
  const name = channel.exec(text)?.[0];
  if (!name) return;
  if (/企业微信|企微|wecom|wxwork/iu.test(name)) return 'wecom';
  if (/飞书|feishu|lark/iu.test(name)) return 'lark';
  if (/钉钉|dingtalk/iu.test(name)) return 'dingtalk';
  return 'wechat';
}

export function forbidsImDispatch(prompt: string): boolean {
  return /(?:不要|不用|暂不|禁止|不得|别|无需|不能|不许|不必)\s*(?:真的|实际|直接|自动|立即|现在|再)?\s*(?:(?:用|通过|在)?(?:企业微信|企微|微信|飞书|钉钉)(?:里|中|上)?)?(?:(?:给|向)[\p{L}\p{N}_.· -]{1,32}?)?(?:发|转发|传给)|只(?:写|起草|草拟|拟稿|生成草稿)|\b(?:do not|don't|never)\s+send\b/iu.test(
    prompt.replace(quoted, '')
  );
}

export function namedAttachment(text: string): string | undefined {
  const reference =
    /(?:刚才下载|最近下载|当前选中|选中|刚下载|发送(?:文件|附件)?|附件|文件)的?\s*[「“"]?([^\s「」“”",，。；;!?！？]+?\.[a-z0-9]{1,10})(?=发给|发送|用|通过|转发|传给|[\s」”",，。；;!?！？]|$)/iu.exec(
      text
    );
  return reference?.[1] ?? fileName.exec(text)?.[1];
}

export function looksLikeAttachment(value: string): boolean {
  return (
    fileName.test(value) ||
    /^(?:(?:这个|那个|这份|那份|一份|一个|当前选中的|刚才下载的)\s*)?(?:文件|附件|表格|文档|图片|截图|压缩包|PDF|Word|Excel|PPT)\s*$/iu.test(
      value
    )
  );
}

// Extract explicit constraints only. Keep repeated instructions separate. A
// mention in the body of a quoted message cannot introduce a second task.
export function deliveryRequirements(prompt: string, memories?: MemoryItem[]): ImRequirement[] {
  const deliveries: ImRequirement[] = [];
  let app: SupportedImApp | undefined;
  const clauses = prompt.match(/(?:「[^」]*」|“[^”]*”|『[^』]*』|"[^"]*"|[^，。！？；;!?\n])+/gu) ?? [];
  for (const clause of clauses) {
    const instruction = clause.replace(quoted, ' ');
    const verb =
      /发送|发给|发到|转发|发(?:一)?(?:条|句|个)(?:话|消息|文件)?|发(?=[:：\s「“"])|\bsend\b/iu.exec(
        instruction
      );
    const prefix = verb ? instruction.slice(0, verb.index) : instruction;
    app = imChannel(prefix) ?? app;
    if (!verb || forbidsImDispatch(instruction) || /邮件|表单|申请|订单/u.test(prefix)) continue;
    const after = instruction.slice(verb.index + verb[0].length).trim();
    const to =
      /(?:发给|发到|转发给|发送给|发送到)\s*(?:(?:企业微信|企微|微信|飞书|钉钉)(?:上的|里的|中的)?)?([\p{L}\p{N}_.· -]{1,32})$/u.exec(
        instruction
      );
    const destination =
      (to && /^(?:发给|发到|转发给|发送给|发送到)\s*(?:企业微信|企微|微信|飞书|钉钉)/u.test(to[0])
        ? imChannel(to[0])
        : undefined) ?? app;
    if (!destination || /^(?:邮件|表单|申请|订单)/u.test(after)) continue;
    const name = /(?:给|向)\s*([\p{L}\p{N}_.· -]{1,32})$/u.exec(prefix)?.[1]?.trim() ?? to?.[1]?.trim();
    const recipient = name ? resolveContactAlias(memories, destination, name).resolvedRecipient : undefined;
    const namedFile = namedAttachment(clause);
    const isText =
      /消息|句话|条/u.test(verb[0]) ||
      /^(?:一?条)?(?:消息|文字|问候)/u.test(after) ||
      /(?:发|发送)\s*[:：]?\s*[「“"]/u.test(clause);
    const isFile =
      !isText &&
      (Boolean(namedFile) ||
        /(?:附件|文件|文档|表格|截图|图片|压缩包|PDF|Excel|Word|PPT)/iu.test(instruction));
    const explicitBody =
      !isFile &&
      /(?:发(?:送)?(?:一?条消息|消息)?|说)\s*[:：]?\s*(?:「([^」]+)」|“([^”]+)”|"([^"]+)")\s*$/u.exec(clause);
    deliveries.push({
      app: destination,
      recipient,
      action: isFile ? 'send_file' : isText || explicitBody ? 'send_text' : undefined,
      file: isFile ? namedFile : undefined,
      text: explicitBody ? explicitBody.slice(1).find(Boolean)?.trim() : undefined
    });
  }
  return deliveries;
}

export function matchesDelivery(expected: ImRequirement, target: ImSendTarget): boolean {
  if (expected.app !== target.app || (expected.action && expected.action !== target.action)) return false;
  if (expected.recipient && expected.recipient !== target.recipient) return false;
  if (expected.text && expected.text !== target.text) return false;
  if (!expected.file) return true;
  if (!target.filePath) return false;
  return path.isAbsolute(expected.file)
    ? path.normalize(expected.file) === path.normalize(target.filePath)
    : path.basename(expected.file) === path.basename(target.filePath);
}

export function assessDeliveries(expected: ImRequirement[], records: ImDispatchRecord[]) {
  // A broad requirement must not consume the only match for a more specific one.
  const owner = new Map<string, number>();
  function assign(index: number, visited: Set<string>): boolean {
    for (const record of records) {
      if (!record.verified || visited.has(record.id) || !matchesDelivery(expected[index], record.target))
        continue;
      visited.add(record.id);
      const previous = owner.get(record.id);
      if (previous === undefined || assign(previous, visited)) {
        owner.set(record.id, index);
        return true;
      }
    }
    return false;
  }
  return expected.map((item, index) => ({
    label:
      '核对' +
      IM_APP_LABELS[item.app] +
      (item.recipient ? '「' + item.recipient + '」' : '') +
      (item.action === 'send_file' ? '附件 ' + (item.file ?? '') : '发送记录'),
    passed: assign(index, new Set())
  }));
}
