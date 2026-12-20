import path from 'node:path';
import type { MemoryItem, TaskCheckpoint, TaskRequirements } from '../../shared/types';
import { browserDraftOnly } from './browserEffects';
import { matchesDelivery } from './imIntent';
import { captureTaskRequirements } from './taskRequirements';
import { captureOutputContent, maskContentLiterals, tokenizeOutputLiterals } from './outputContentIntent';

const additive =
  /(?:再|额外|另外|另行|另)(?:帮我)?(?:生成|创建|新建|导出|写|加|输出|交付)|\b(?:another|more|additional|extra|also)\b/iu;
const cancellation =
  /^(?:(?:取消|不再|不用|不要|无需|别)(?:再)?(?:生成|创建|交付|输出|导出|制作|写出|写入|需要|保留输出)?\s*(?:文件)?\s*[:：]?\s*(.+?)(?:了)?|(?:cancel|skip|omit|drop|do not|don't|no longer)\s+(?:(?:create|creating|generate|generating|write|writing|deliver|need|output)\s+)?(?:the\s+)?(?:file\s+)?(.+))$/iu;
const replacement =
  /^(?:(?:把|将)?(?:输出文件|文件名|输出|文件)?(?:从|由)?\s*(.*?)\s*(?:改为|改成|换成|重命名为|更名为|改名为)\s*(?:生成|创建|交付|输出|导出|写出)?\s*(.+)|(?:change|rename|replace|switch)\s+(.+?)\s+(?:to|with)\s+(.+)|(?:write|create|generate|use|deliver)\s+(.+?)\s+instead of\s+(.+))$/iu;

interface Amendment {
  from: string;
  to?: string;
}

type ActionHistory = Pick<
  TaskCheckpoint,
  'browserEffects' | 'imDispatches' | 'handedOffAction' | 'handedOffReceipts' | 'weChatDispatch'
>;
type Withdrawal = 'submit' | 'send' | 'message' | 'draft';

// Only retire obligations when the instruction is unequivocal AND the execution guard
// will block the operation. "Do not send twice" still requires one successful receipt.
function actionWithdrawal(clause: string): Withdrawal | undefined {
  if (!browserDraftOnly(clause)) return;
  const text = clause.replace(/^(?:改为|改成|这次|现在|先|暂时|请)\s*/u, '');
  if (
    /^(?:(?:只|仅)(?:需|能)?(?:保存|保留|写|填写?)?草稿|draft[- ]only|(?:save|leave) (?:it )?as a draft)$/iu.test(
      text
    )
  )
    return 'draft';
  const stop = text
    .replace(/^(?:只|仅)(?:保存|保留|写|填写?)?草稿\s*/u, '')
    .replace(/^(?:只|仅)(?:需要?|能)?(?:填写?|录入)(?:表单|表格|表|字段|内容)?\s*/u, '')
    .match(
      /^(?:(?:不要|别|禁止|严禁|不得|不允许|无需|不必|不)\s*(?:点击|按下)?\s*|(?:do not|don't|never|must not|without)\s+)(.+?)(?:了)?$/iu
    )?.[1];
  if (!stop) return;
  if (/^(?:提交(?:表单|申请|订单|审批)?|submit(?:ting)?(?: the (?:form|order|request))?)$/iu.test(stop))
    return 'submit';
  if (/^(?:发送邮件|send(?:ing)? (?:the )?email)$/iu.test(stop)) return 'submit';
  if (/^(?:发送消息|send(?:ing)? (?:the )?message)$/iu.test(stop)) return 'message';
  if (/^(?:发送|send(?:ing)?)$/iu.test(stop)) return 'send';
}

function retireActions(requirements: TaskRequirements, withdrawn: Set<Withdrawal>, history?: ActionHistory) {
  if (!withdrawn.size) return;
  const send = withdrawn.has('send') || withdrawn.has('draft') || withdrawn.has('message');
  // Email sends share the generic submit check. When a distinct IM delivery exists,
  // a send-only cancellation must not drop an unrelated form submission.
  const submit =
    withdrawn.has('submit') ||
    withdrawn.has('draft') ||
    (withdrawn.has('send') && !requirements.deliveries?.length && !requirements.effects.includes('message'));
  const dispatched = history?.imDispatches ?? [];
  if (send && requirements.deliveries) {
    const targets = dispatched.map(({ target }) => target);
    if (history?.weChatDispatch) {
      const { recipient, text } = history.weChatDispatch;
      targets.push({ app: 'wechat', action: 'send_text', recipient, text });
    }
    requirements.deliveries = requirements.deliveries.filter((item) => {
      const index = targets.findIndex((target) => matchesDelivery(item, target));
      if (index < 0) return false;
      targets.splice(index, 1);
      return true;
    });
  }
  // Attempted actions, including those still awaiting a receipt, must remain independently verifiable.
  requirements.effects = requirements.effects.filter((kind) => {
    if (kind === 'submit' && submit)
      return Boolean(
        history?.handedOffAction ||
        history?.handedOffReceipts?.some((item) => item.submit) ||
        history?.browserEffects?.some((entry) => entry.kind === kind)
      );
    if (kind === 'message' && send) return Boolean(dispatched.length || history?.weChatDispatch);
    return true;
  });
}

// Only replace or cancel an exact existing deliverable. Never interpret a mention in
// quoted prose, code, or a request to edit a file's contents as a filename change.
function parseAmendments(instruction: string, requirements: TaskRequirements, cwd: string) {
  const { quotes, masked: tokens } = tokenizeOutputLiterals(instruction);
  const masked = tokens.replace(/(?:并且|并|然后)\s*(?=写入\s*\0\d+\0)/gu, '，');
  const restore = (value: string) => value.replace(/\0(\d+)\0/g, (_, id) => quotes[Number(id)]);
  const resolve = (token: string) => {
    const raw = token.trim();
    const name = /^\0\d+\0$/.test(raw) ? restore(raw).slice(1, -1).trim() : raw;
    if (!name || raw.includes(' ') || /[\0\n\x60“”"「」『』‘’]/u.test(name)) return;
    return path.resolve(cwd, name.replaceAll('\\', path.sep));
  };
  const amendments: Amendment[] = [];
  const withdrawals = new Set<Withdrawal>();
  const outputs = new Set(requirements.outputs.map((item) => item.path));
  const text = masked.replace(/[^。！？；;!?\n]+[?？]?/gu, (sentence) => {
    if (
      /[?？]$|如何|怎么|是否|例如|比如|示例|举例|如果|假如|\b(?:how|why|example|explain|what if|if)\b/iu.test(
        sentence
      )
    ) {
      return sentence;
    }
    return sentence.replace(/[^，,]+/gu, (fragment) => {
      const clause = fragment
        .trim()
        .replace(/^(?:请|再|然后|另外|并且|并|please\s+|then\s+)+/iu, '')
        .replace(/\.$/, '');
      const retired = actionWithdrawal(
        restore(clause).replace(/(点击|按下)\s*[“「"'](发送|提交)[”」"']/u, '$1$2')
      );
      if (retired) {
        withdrawals.add(retired);
        return '';
      }
      const keep =
        /^(?:别|不要|不用|无需|不再|禁止|不必|勿)(?:再)?(?:修改|改动|编辑|更新|覆盖|改|动|碰)\s*(.+)$/u.exec(
          clause
        );
      if (keep) return '保留 ' + keep[1];
      const change = replacement.exec(clause);
      if (change) {
        const source = change[1] ?? change[3] ?? change[6];
        const target = change[2] ?? change[4] ?? change[5];
        if (
          /^\0\d+\0$/u.test(target) &&
          /^(?:创建|生成|新建|写入|修改|create|write|update)\s+/iu.test(restore(target).slice(1))
        ) {
          const original = restore(clause);
          return maskContentLiterals(original) !== original ? fragment : '';
        }
        const from = source
          ? resolve(source)
          : outputs.size === 1 && requirements.minimumOutputs <= 1
            ? requirements.outputs[0].path
            : undefined;
        const to = resolve(target);
        if (from && outputs.has(from) && to && from !== to) {
          amendments.push({ from, to });
          return '生成 ' + target;
        }
      }
      const cancelled = cancellation.exec(clause);
      if (cancelled) {
        const from = resolve(cancelled[1] ?? cancelled[2]);
        if (from && outputs.has(from)) {
          amendments.push({ from });
          return '';
        }
        if (/^(?:取消|skip\b|cancel\b|omit\b|drop\b)/iu.test(clause)) return '';
      }
      // Common short follow-ups use a bare verb not accepted by the original request parser.
      return fragment.replace(/^(\s*(?:请)?(?:再|另|另外|额外))(?:加|写)(?!入|出)/u, '$1生成');
    });
  });
  return { text: restore(text), amendments, additional: additive.test(masked), withdrawals };
}

/** Extend the current contract without recapturing the baseline of any existing requirement. */
export async function extendTaskRequirements(
  requirements: TaskRequirements,
  instruction: string,
  workspaceDir: string,
  cwd: string,
  memories?: MemoryItem[],
  history?: ActionHistory
): Promise<void> {
  const { text, amendments, additional, withdrawals } = parseAmendments(instruction, requirements, cwd);
  const added = await captureTaskRequirements(text, workspaceDir, cwd, memories);
  const preserve = new Map(requirements.preserve.map((item) => [item.path, item]));
  for (const item of added.preserve) {
    if (!preserve.has(item.path)) preserve.set(item.path, item);
  }
  const outputs = new Map(requirements.outputs.map((item) => [item.path, item]));
  const existingPaths = new Set(outputs.keys());
  let content = [...(requirements.outputContent ?? [])];
  const withdrawn = new Set(requirements.withdrawnOutputs);
  const incoming = new Map(
    added.outputs.filter((item) => !preserve.has(item.path)).map((item) => [item.path, item])
  );
  let cancelled = 0;
  for (const { from, to } of amendments) {
    // Out-of-workspace, protected, or unrecognized replacements cannot relax the old contract.
    if (incoming.has(from) || (to && (!incoming.has(to) || outputs.has(to)))) continue;
    if (outputs.delete(from)) {
      if (to) content = content.map((rule) => (rule.path === from ? { ...rule, path: to } : rule));
      withdrawn.add(from);
      if (!to) cancelled++;
    }
  }
  for (const file of preserve.keys()) {
    if (outputs.delete(file)) cancelled++;
  }
  let minimum = Math.max(requirements.minimumOutputs - cancelled, added.minimumOutputs);
  if (minimum && additional && !amendments.length) {
    // "Two more reports" is additive, while restating the same named file cannot increase the count.
    const existing = Math.max(requirements.minimumOutputs - cancelled, outputs.size);
    const repeated = [...incoming.keys()].filter((file) => outputs.has(file)).length;
    minimum = Math.max(minimum, existing + Math.max(incoming.size, added.minimumOutputs) - repeated);
  }
  for (const [file, item] of incoming) {
    withdrawn.delete(file);
    if (!outputs.has(file)) outputs.set(file, item);
  }
  if (withdrawn.size || requirements.withdrawnOutputs) requirements.withdrawnOutputs = [...withdrawn];
  requirements.outputs = [...outputs.values()];
  content = content.filter((rule) => outputs.has(rule.path));
  // The standalone parser sees newly named files but can miss a subject before the
  // edit verb. Rebind the whole note to the merged contract before replacing text.
  const additions = [
    ...captureOutputContent(text, workspaceDir, cwd, [...outputs.keys()], existingPaths).filter((rule) =>
      existingPaths.has(rule.path)
    ),
    ...(added.outputContent ?? []).filter((rule) => !existingPaths.has(rule.path))
  ];
  for (const rule of additions) {
    if (!outputs.has(rule.path)) continue;
    if (rule.kind === 'exact') {
      content = content.filter((old) => old.path !== rule.path || old.kind !== 'exact');
    }
    if (!content.some((old) => old.path === rule.path && old.kind === rule.kind && old.text === rule.text))
      content.push(rule);
  }
  if (content.length || requirements.outputContent) requirements.outputContent = content;
  requirements.preserve = [...preserve.values()];
  requirements.minimumOutputs = minimum;
  retireActions(requirements, withdrawals, history);
  requirements.effects = [...new Set([...requirements.effects, ...added.effects])];
  // Repeated explicit sends are separate obligations, each requiring a distinct verified receipt.
  if (added.deliveries?.length) (requirements.deliveries ??= []).push(...added.deliveries);
}
