import { assessDeliveries, deliveryRequirements } from './imIntent';
import type { ImDispatchRecord } from '../../shared/imDispatch';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import path from 'node:path';
import type { BrowserEffectRecord, FileOutputCheck, MemoryItem, TaskCheck, TaskRequirements } from '../../shared/types';
import { prepareFileOutput } from './taskChecks';

const fileTypes = 'docx?|xlsx?|pptx?|pdf|csv|tsv|txt|md|json|html?|png|jpe?g|webp|zip|xml|yaml|yml';
const paths = new RegExp('(?:[`「“"]([^\\n`」”"]+\\.(?:' + fileTypes + '))[`」”"]|((?:[A-Za-z]:)?[\\p{L}\\p{N}_./\\\\~-]+\\.(?:' + fileTypes + ')))(?![\\p{L}\\p{N}_/\\\\])', 'giu');
const outputIntent = /(?:生成|创建|制作|交付|输出|导出|另存(?:为)?|保存(?:到|为)?|写(?:入|出)|(?:create|generate|deliver|export|save(?: as)?|write)\b)\s*(?:名为|到|为)?\s*/giu;
const preserveIntent = /(?:不要(?:修改|覆盖|改动)|(?:保持|保留|确保)\s*|(?:keep|leave|preserve|do not (?:modify|overwrite))\s+)([^。！？；;!?\n]*?)(?:\s*(?:原样|不变|不动|unchanged|intact)|$|(?=[。！？；;!?\n]))/giu;

function mentionedFiles(text: string, workspace: string, cwd: string): string[] {
  return [...text.matchAll(paths)]
    .map((match) => path.resolve(cwd, match[1] ?? match[2]))
    .filter((file) => {
      const relative = path.relative(workspace, file);
      return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
    });
}

function explicitCount(text: string): number {
  const n = /(?:生成|创建|制作|交付|输出|导出|写出)\s*([2-9二两三四五六七八九])\s*(?:份|个|张)\s*(?:(?:不同的|独立的|可编辑的)\s*)?(?:文件|文档|报告|表格|图片)|\b(?:create|generate|deliver|export|write)\s+(two|three|four|five|[2-9])\s+(?:separate\s+|editable\s+)?(?:files|documents|reports|spreadsheets|images)\b/i.exec(text);
  const token = n?.[1] ?? n?.[2]?.toLowerCase();
  if (!token) return 0;
  return Number(token) || ({ 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, two: 2, three: 3, four: 4, five: 5 } as Record<string, number>)[token] || 0;
}

async function currentDigest(file: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    for await (const item of createReadStream(file)) hash.update(item);
    return hash.digest('hex');
  } catch { return null; }
}

export async function captureTaskRequirements(text: string, workspace: string, cwd: string, memories?: MemoryItem[]): Promise<TaskRequirements> {
  const protectedFiles = new Set([...text.matchAll(preserveIntent)].flatMap((part) => mentionedFiles(part[1], workspace, cwd)));
  const outputFiles = new Set<string>();
  for (const clause of text.split(/[。！？；;!?\n]/)) {
    const matches = [...clause.matchAll(outputIntent)];
    for (const [index, verb] of matches.entries()) {
      const span = clause.slice(verb.index! + verb[0].length, matches[index + 1]?.index);
      for (const file of mentionedFiles(span.split(/(?:并(?:保留|读取)|不要|且保持|without (?:changing|modifying)|preserv(?:e|ing)|from\s+)/i)[0], workspace, cwd)) {
        if (!protectedFiles.has(file)) outputFiles.add(file);
      }
    }
  }
  const deliveries = deliveryRequirements(text, memories);
  const effects: TaskRequirements['effects'] = [];
  for (const clause of text.split(/[，。！？；;!?\n]/)) {
    if (/不要|不得|无需|不(?:点击|要|发送|提交|上传)|禁止|仅|只(?:填|检查|下载)|\b(?:no|not|without|only|don't)\b/i.test(clause)) continue;
    if (/(?:微信|企微|飞书|钉钉|wechat|wecom|lark|feishu|dingtalk)/iu.test(text) &&
        /(?:发送|发给|发到|转发|发(?:一)?(?:条|句)(?:话|消息)|\bsend\b)/iu.test(clause) && !/邮件|表单|申请|订单/.test(clause)) effects.push('message');
    else if (/(?:提交|发送)(?:该|此|这份|这张|上述|当前|网页|审批)*\s*(?:表单|审批|邮件|消息|申请|订单)|\b(?:submit|send)\s+(?:the\s+)?(?:form|request|message|email|order)\b/i.test(clause)) effects.push('submit');
    if (/(?:上传|附加)(?:该|此|当前|附件|文件|\s)*\s*(?:附件|文件)|\bupload\s+(?:the\s+)?(?:file|attachment)\b/i.test(clause)) effects.push('upload');
  }
  return {
    outputs: await Promise.all([...outputFiles].map((file) => prepareFileOutput(file))),
    minimumOutputs: explicitCount(text),
    preserve: await Promise.all([...protectedFiles].map(async (file) => ({ path: file, digest: await currentDigest(file) }))),
    deliveries,
    effects: [...new Set(deliveries.length ? effects.filter((item) => item !== 'message') : effects)]
  };
}

export function hasTaskRequirements(contract: TaskRequirements): boolean {
  return Boolean(contract.outputs.length || contract.minimumOutputs || contract.preserve.length || contract.effects.length || contract.deliveries?.length);
}

export function protectOriginalFiles(requirements: TaskRequirements, destinations: Array<string | undefined>) {
  if (!requirements.preserve.length) return;
  for (const destination of destinations) {
    if (!destination) continue;
    const actual = realpathSync.native;
    const identity = (file: string) => {
      try { return actual(file); } catch { return file; }
    };
    if (requirements.preserve.some((protectedFile) => protectedFile.path === destination ||
        identity(protectedFile.path) === identity(destination))) {
      throw new Error('用户要求保留该原始文件，已阻止覆盖。请另存副本。');
    }
  }
}

export function attachRequiredOutputs(requirements: TaskRequirements, checks: TaskCheck[]) {
  for (const required of requirements.outputs) {
    const existing = checks.findIndex((check): check is FileOutputCheck => check.type === 'file_output' && check.path === required.path);
    const declared = checks[existing];
    if (declared?.type === 'file_output') checks[existing] = { ...declared, baseline: required.baseline };
    else checks.push(required);
  }
}

export async function assessTaskRequirements(requirements: TaskRequirements, checks: TaskCheck[], results: boolean[],
  receipts: BrowserEffectRecord[], workspace: string, messages: ImDispatchRecord[] = []) {
  const verifiedOutputs = new Set(checks.flatMap((check, index) => check.type === 'file_output' && results[index] ? [check.path] : []));
  const label = (file: string) => path.relative(workspace, file);
  return [
    ...requirements.outputs.map((check) => ({ label: '交付 ' + label(check.path), passed: verifiedOutputs.has(check.path) })),
    ...(requirements.minimumOutputs > requirements.outputs.length ? [{
      label: '交付至少 ' + requirements.minimumOutputs + ' 份独立文件', passed: verifiedOutputs.size >= requirements.minimumOutputs
    }] : []),
    ...await Promise.all(requirements.preserve.map(async ({ path: file, digest }) => ({
      label: '保留 ' + label(file) + ' 不变', passed: digest !== null && digest === await currentDigest(file)
    }))),
    ...assessDeliveries(requirements.deliveries ?? [], messages),
    ...requirements.effects.map((kind) => kind === 'message' ? {
      label: '核对即时通讯发送记录', passed: messages.some((entry) => entry.verified)
    } : ({
      label: kind === 'submit' ? '核对提交或发送结果' : '核对上传结果',
      passed: receipts.some((receipt) => receipt.kind === kind && receipt.receipt?.confirmed)
    }))
  ];
}
