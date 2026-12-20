import { createHash } from 'node:crypto';
import type { BrowserEvidencePage, SemanticBrowserEngine } from '../drivers/browserEngine';
import type { BrowserCheck, BrowserEffectRecord, BrowserProfile } from '../../shared/types';
import { newSubmissionReceipts, sameEvidenceTarget, type EvidenceTarget } from './browserEvidenceReview';
import { tokenizeOutputLiterals } from './outputContentIntent';

export const BROWSER_EFFECT_LABEL = /提交|确认发送|发送|发布|立即支付|上传|删除|转账|确认订单|儲存|上傳|發送|\b(send|submit|publish|upload|pay|delete|place order)\b/i;
export const BROWSER_ENTER = /(?:^|\+)(?:enter|return)$/i;

export function browserDraftOnly(request: string): boolean {
  const text = request.normalize('NFKC');
  return /(?:只|仅)(?:需|能|允许)?\s*(?:填写?|保存|保留)?\s*草稿/.test(text) ||
    /(?:不要|别|禁止|严禁|不得|不允许|无需|不必|不)\s*(?:点击|按下)?\s*[「『“"']?\s*(?:提交|发送|发布)(?![ \t]*(?:两次|第二次|多次|重复|记录|历史))/.test(text) ||
    /\b(?:draft[- ]only|(?:fill|save|leave)\b[^\n.!?;]{0,40}\bas a draft)\b/i.test(text) ||
    /\b(?:do not|don't|never|must not|without)\s+(?:click(?:ing)?\s+(?:the\s+)?)?(?:submit(?:ting)?|send(?:ing)?|publish(?:ing)?)\b(?![ \t]+(?:again|twice|more than once|a second time|history))/i.test(text);
}

export const DRAFT_SUBMISSION_BLOCKED = '用户明确要求只填写草稿或禁止提交。已拦截提交操作，可以继续填写并核对字段。';

export function draftFieldInstruction(
  request: string,
  label: string
): { preserve: true } | { expected: string } | undefined {
  const rule = parseFieldInstruction(request, label, 'draft');
  return rule && 'checked' in rule ? undefined : rule;
}

export function handoffFieldInstruction(
  request: string,
  label: string
): { preserve: true } | { expected: string } | { checked: boolean } | undefined {
  return parseFieldInstruction(request, label, 'handoff');
}

// Match the whole command so a question, a partial name or a reference to a
// different control cannot be interpreted as permission to toggle this one.
function checkboxCommand(named: string, checked: boolean): RegExp {
  const chinese = checked
    ? '(?:勾选上?|勾上|打勾|开启|打开|启用)'
    : '(?:取消勾选|取消打勾|去掉勾选|关闭|禁用|(?:不要|别|勿|不)\\s*再?\\s*勾选)';
  const english = checked
    ? '(?:check|tick|enable|turn on)'
    : "(?:uncheck|untick|disable|turn off|(?:do not|don't|never)\\s+(?:check|tick))";
  const chineseTarget = named + '(?:\\s*复选框)?';
  const target = '(?:the\\s+)?' + named + '(?:\\s+checkbox)?';
  const variants = [
    chinese + '\\s*' + chineseTarget,
    '(?:把|将|在)?\\s*' + chineseTarget + '\\s*' + chinese,
    english + '\\s+' + target,
    '(?:leave|keep)\\s+' + target + '\\s+' + (checked ? 'checked' : 'unchecked')
  ];
  return new RegExp('^(?:' + variants.join('|') + ')$', 'iu');
}

function parseFieldInstruction(
  request: string,
  label: string,
  mode: 'draft' | 'handoff'
): { preserve: true } | { expected: string } | { checked: boolean } | undefined {
  const name = label.trim();
  if (!name || /[\0\x01]/u.test(name)) return;

  // Split only outside literal values. A quote matching this label can also
  // occupy the field position, but its contents must never become an instruction.
  const { masked, quotes } = tokenizeOutputLiterals(request);
  let text = masked
    // Never treat the rest of an unmatched or multiline quote as editable fields.
    .replace(/(?:[“”‘’「」『』"\x60]|(?<!\w)').*$/su, '\0')
    .replace(/\0(\d+)\0/gu, (token, id: string) =>
      quotes[Number(id)].slice(1, -1) === name ? '\x01' : token
    )
    .replace(/(?:并且?|然后|同时)(?=保留|保持|别改|不要改|不要修改)/gu, '，');
  if (mode === 'handoff') {
    text = text
      // A bare 再 can be part of a negation, for example 不要再勾选.
      .replace(/(?:并且?|然后|同时)再?\s*(?=(?:取消|不要|不|别|勿)?勾选|开启|打开|关闭|启用|禁用)/gu, '，')
      .replace(
        /,?\s+(?:and|then)\s+(?=(?:check|uncheck|tick|untick|enable|disable|turn on|turn off|keep|leave)\s)/giu,
        ', '
      );
  }
  const field = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = '(?:' + field + '|\\x01)';
  const preserve = new RegExp(
    '^(?:' +
      [
        '(?:保留|保持)\\s*' + named + '\\s*(?:原样|不变|原值)?',
        '(?:不要|别|勿|禁止|不得)\\s*(?:修改|改动|更改|改|动|填写?|覆盖)\\s*' + named,
        named + '\\s*(?:保持不变|保留原样|不变|不改|不要改动|不要修改|不要更改|不要切换)',
        '(?:leave|keep)\\s+(?:the\\s+)?' + named + '\\s+(?:unchanged|as is)',
        "(?:do not|don't|never)\\s+(?:change|edit|modify)\\s+(?:the\\s+)?" + named
      ].join('|') +
      ')$',
    'iu'
  );
  const chinese =
    '(?:把|将|在)?\\s*(?:(?:原|当前|已授权的)?(?:网页|页面|标签页|表单)的)?' +
    named +
    '\\s*(?:(?:下拉框|下拉菜单)(?:中|里)?\\s*)?(?:填写[为成]?|填[为入成]?|选[择中]?[为成]?|切换[为到]|设置?为|改[为成]|输入)';
  const english = '(?:set|change|fill)\\s+(?:the\\s+)?' + named + '\\s+(?:to|with)\\s+';
  const assignment = new RegExp('^(?:' + chinese + '|' + english + ')', 'iu');
  const choose =
    mode === 'handoff'
      ? new RegExp(
          '^(?:select|choose)\\s+(.+?)\\s+(?:for|from|in)\\s+(?:the\\s+)?' + named + '(?:\\s+dropdown)?$',
          'iu'
        )
      : undefined;
  const enable = mode === 'handoff' && checkboxCommand(named, true);
  const disable = mode === 'handoff' && checkboxCommand(named, false);
  let checked: boolean | undefined;
  let expected: string | undefined;
  for (const sentence of text.split(/[。；！;!\n]|\.(?=\s|$)/u)) {
    if (/[?？]|^\s*(?:例如|比如|示例|如果|假如|假设|如何|怎么|是否|if\b|for example\b)/iu.test(sentence))
      continue;
    for (const part of sentence.split(/[，、]|,(?=\s|\p{Script=Han})/u)) {
      const clause = part
        .trim()
        .replace(/^(?:请(?:帮我|务必)?|帮我|务必|然后|再|please\s+|and\s+|then\s+)\s*/iu, '')
        .replace(
          /(?:(?:并且?|然后|再)(?:提交|发送|发布)(?:表单|申请|订单)?|\band\s+submit(?:\s+the\s+form)?)$/iu,
          ''
        )
        .trim();
      if (preserve.test(clause)) return { preserve: true };
      if (enable && disable) {
        const on = enable.test(clause);
        if (on || disable.test(clause)) {
          if (checked !== undefined && checked !== on) return { preserve: true };
          checked = on;
          continue;
        }
      }
      if (expected !== undefined) continue;
      const prefix = assignment.exec(clause);
      const value = prefix ? clause.slice(prefix[0].length).trim() : choose?.exec(clause)?.[1].trim();
      if (!value) continue;
      const token = /^\0(\d+)\0$/u.exec(value);
      if (token) expected = quotes[Number(token[1])].slice(1, -1);
      else if (value === '\x01') expected = name;
      else if (value && !/[\0\x01“”「」『』"]/u.test(value)) expected = value;
    }
  }
  if (checked !== undefined) return expected === undefined ? { checked } : { preserve: true };
  return expected === undefined ? undefined : { expected };
}

export function isReceiptTab(browser: SemanticBrowserEngine, originTabId?: string): boolean {
  if (!originTabId) return true;
  const active = browser.getActionTabId();
  return active === originTabId || (!browser.isUsingExternalCdp() &&
    Boolean(browser.getState().tabs?.some((tab) => tab.id === active && tab.openerId === originTabId)));
}

export async function inspectBrowserEffect(args: Record<string, unknown>, browser: SemanticBrowserEngine) {
  const action = String(args.action ?? '');
  const key = typeof args.key === 'string' ? args.key.trim() : typeof args.text === 'string' ? args.text.trim() : '';
  if (!['click_ref', 'fill_ref', 'press_key', 'upload_files'].includes(action) ||
      (action === 'fill_ref' && args.pressEnter !== true) ||
      (action === 'press_key' && !BROWSER_ENTER.test(key))) return;
  const explicit = ['submit', 'send', 'upload'].includes(String(args.intent));
  const probe = await browser.describeActionTarget(String(args.ref ?? ''));
  if (action === 'click_ref' && !explicit && !probe?.submit && !BROWSER_EFFECT_LABEL.test(probe?.label || '')) return;
  const url = probe?.url || browser.getActiveTaskUrl();
  if (!url) return;
  const kind = action === 'upload_files' ? 'upload' : 'submit';
  // Form identity intentionally unifies explicit button clicks, fill-and-submit
  // and Enter after reload or navigation back. Transient DOM refs are excluded.
  const subject = kind === 'submit' && probe?.form
    ? [probe.form, probe.destination, probe.formMethod]
    : probe?.semantic || args.ref || '<default>';
  return {
    key: createHash('sha256').update(JSON.stringify([browser.getState().profile, url, kind, subject])).digest('hex'),
    kind,
    url
  } as const;
}

export class BrowserEffectJournal {
  private observedSubmission?: { key: string; before: BrowserEvidencePage; after: EvidenceTarget };

  constructor(private records: BrowserEffectRecord[], private save: () => void, private draft = false) {}

  get draftOnly() { return this.draft; }

  restrictToDraft() { this.draft = true; }

  repeated(key: string) {
    return this.records.some((record) => record.key === key);
  }

  reserve(key: string, kind: BrowserEffectRecord['kind'], receipt?: BrowserCheck, originTabId?: string) {
    if (this.repeated(key)) throw new Error('上次操作结果仍待确认，已拦截重复提交或上传。请查阅回执或历史记录。');
    if (this.records.length >= 128) throw new Error('本次任务的提交记录过多，请核对结果后继续。');
    this.records.push({ key, kind, at: Date.now(), originTabId, receipt: receipt ? { check: receipt, confirmed: false } : undefined });
    this.save();
  }

  confirmReceipt(key: string) {
    const record = this.records.find((entry) => entry.key === key);
    if (!record?.receipt || record.receipt.confirmed) return;
    record.receipt.confirmed = true;
    this.save();
  }

  observeSubmission(key: string, before: BrowserEvidencePage, after: EvidenceTarget) {
    if (before.tabId !== after.tabId || new URL(before.url).origin !== new URL(after.url).origin) return;
    this.observedSubmission = { key, before, after };
  }

  reviewableReceipt(page: BrowserEvidencePage) {
    const observed = this.observedSubmission;
    const record = this.records.length === 1 ? this.records[0] : undefined;
    if (!observed || record?.key !== observed.key || record.receipt || !sameEvidenceTarget(observed.after, page)) return;
    const lines = newSubmissionReceipts(observed.before, page);
    if (lines.length) return { key: record.key, lines };
  }

  predatesSubmission(check: BrowserCheck, tabId: string | undefined) {
    const observed = this.observedSubmission;
    if (check.type !== 'page_text' || !observed || observed.after.tabId !== tabId || observed.after.url !== check.url) return false;
    const expected = check.expected.normalize('NFKC').replace(/\s+/g, ' ').trim();
    return Boolean(expected && observed.before.lines.join(' ').includes(expected));
  }

  recordReviewedReceipt(key: string, url: string, line: string) {
    const record = this.records.find((entry) => entry.key === key);
    if (!record || record.receipt) return;
    record.receipt = { check: { type: 'page_text', url, expected: line }, confirmed: true };
    this.save();
  }

  async verifyReceipts(browser: SemanticBrowserEngine, profile?: BrowserProfile, needsManualReview = false): Promise<boolean[]> {
    const withReceipts = this.records.filter((entry) => entry.receipt);
    return Promise.all(withReceipts.map(async (entry) => {
      const receipt = entry.receipt!;
      if (receipt.confirmed) return true;
      if (profile && profile !== browser.getState().profile) return false;
      if (needsManualReview || !isReceiptTab(browser, entry.originTabId)) return false;
      if (!await browser.verifyCheck(receipt.check, 'receipt').catch(() => false) || !isReceiptTab(browser, entry.originTabId)) return false;
      this.confirmReceipt(entry.key);
      return true;
    }));
  }

  release(key: string) {
    const index = this.records.findIndex((record) => record.key === key);
    if (index >= 0) {
      this.records.splice(index, 1);
      this.save();
    }
  }
}
