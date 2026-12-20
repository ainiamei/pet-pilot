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
  const name = label.trim();
  if (!name || /[\0\x01]/u.test(name)) return;

  // Split only outside literal values. A quote matching this label can also
  // occupy the field position, but its contents must never become an instruction.
  const { masked, quotes } = tokenizeOutputLiterals(request);
  const text = masked
    // Never treat the rest of an unmatched or multiline quote as editable fields.
    .replace(/(?:[“”‘’「」『』"\x60]|(?<!\w)').*$/su, '\0')
    .replace(/\0(\d+)\0/gu, (token, id: string) =>
      quotes[Number(id)].slice(1, -1) === name ? '\x01' : token
    )
    .replace(/(?:并且?|然后|同时)(?=保留|保持|别改|不要改|不要修改)/gu, '，');
  const field = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = '(?:' + field + '|\\x01)';
  const preserve = new RegExp(
    '^(?:' +
      [
        '(?:保留|保持)\\s*' + named + '\\s*(?:原样|不变|原值)?',
        '(?:不要|别|勿|禁止|不得)\\s*(?:修改|改动|更改|改|动|填写?|覆盖)\\s*' + named,
        named + '\\s*(?:保持不变|保留原样|不变|不改|不要改动|不要修改)',
        '(?:leave|keep)\\s+(?:the\\s+)?' + named + '\\s+(?:unchanged|as is)',
        "(?:do not|don't|never)\\s+(?:change|edit|modify)\\s+(?:the\\s+)?" + named
      ].join('|') +
      ')$',
    'iu'
  );
  const chinese =
    '(?:把|将|在)?\\s*(?:(?:原|当前|已授权的)?(?:网页|页面|标签页|表单)的)?' +
    named +
    '\\s*(?:填写[为成]?|填[为入成]?|选择?|设为|改[为成]|输入)';
  const english = '(?:set|change|fill)\\s+(?:the\\s+)?' + named + '\\s+(?:to|with)\\s+';
  const assignment = new RegExp('^(?:' + chinese + '|' + english + ')', 'iu');
  let expected: string | undefined;
  for (const sentence of text.split(/[。；！;!\n]|\.(?=\s|$)/u)) {
    if (/[?？]|^\s*(?:例如|比如|示例|如果|假如|假设|如何|怎么|是否|if\b|for example\b)/iu.test(sentence))
      continue;
    for (const part of sentence.split(/[，、]|,(?=\s|\p{Script=Han})/u)) {
      const clause = part
        .trim()
        .replace(/^(?:请(?:帮我|务必)?|帮我|务必|然后|再|please\s+|and\s+|then\s+)\s*/iu, '');
      if (preserve.test(clause)) return { preserve: true };
      if (expected !== undefined) continue;
      const prefix = assignment.exec(clause);
      if (!prefix) continue;
      const value = clause
        .slice(prefix[0].length)
        .replace(
          /(?:(?:并且?|然后|再)(?:提交|发送|发布)(?:表单|申请|订单)?|\band\s+submit(?:\s+the\s+form)?)$/iu,
          ''
        )
        .trim();
      const token = /^\0(\d+)\0$/u.exec(value);
      if (token) expected = quotes[Number(token[1])].slice(1, -1);
      else if (value === '\x01') expected = name;
      else if (value && !/[\0\x01“”「」『』"]/u.test(value)) expected = value;
    }
  }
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
