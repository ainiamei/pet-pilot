import { randomUUID } from 'node:crypto';
import type { ChatMessage, TaskCheckpoint, ToolCallEntry } from '../../shared/types';
import { TabFieldReview, type FieldInstruction, type TabResult, type TabCommand } from './tabFieldReview';

function normalize(value: string) {
  return value.normalize('NFC').trim().replace(/\s+/g, ' ');
}

function expectedReceipt(value: unknown) {
  if (typeof value !== 'string' || /[\r\n]/.test(value) || !value.trim() || value.trim().length > 200) {
    throw new Error('点击前请指定一行新出现的可见回执，最多 200 个字符。');
  }
  return normalize(value);
}

/** An unacknowledged dispatch survives the model round, including a lost
 * response. Observations can settle it, but never authorize a second click. */
export class TabReceiptReview {
  private page?: string;
  readonly fields: TabFieldReview;
  private outcome?: boolean;
  private checked = false;
  private updateRequired = false;

  constructor(
    private readonly checkpoint: TaskCheckpoint,
    private readonly run: (command: TabCommand) => Promise<TabResult>,
    private readonly save: (reason?: string) => void,
    instruction: FieldInstruction,
    prompt: () => string
  ) {
    this.fields = new TabFieldReview(checkpoint, run, save, instruction, prompt);
  }

  get result(): boolean | undefined {
    if (this.checkpoint.handedOffAction) return false;
    return this.outcome ?? (this.checkpoint.handedOffReceipts?.length ? true : undefined);
  }

  get submission(): string | undefined {
    return this.checkpoint.handedOffReceipts?.find((item) => item.submit)?.receipt;
  }

  get notice(): string | undefined {
    if (this.fields.notice) return this.fields.notice;
    return this.updateRequired
      ? '扩展无法核验回执，未执行点击。请在扩展管理页更新并重新加载 PetPilot 标签页接管 1.3.0 或更高版本。'
      : undefined;
  }

  get needsReadback(): boolean {
    const pending = this.checkpoint.handedOffAction;
    if (!pending && this.fields.id && !this.submission) return true;
    return Boolean(!this.checked && pending?.receipt && pending.receiptId);
  }

  async recheck(message: ChatMessage) {
    const readback: ToolCallEntry = {
      id: randomUUID(),
      name: 'browser_control',
      args: { action: 'snapshot' },
      status: 'running'
    };
    message.toolCalls?.push(readback);
    const started = Date.now();
    try {
      const read = await this.read();
      readback.status = read.blocked ? 'error' : 'done';
      readback.result = read.text;
      if (!read.blocked && !read.login && !this.checkpoint.handedOffAction) {
        if (read.receiptId) readback.verification = 'receipt';
        else if (this.fields.id && this.fields.rows.every(({ passed }) => passed))
          readback.verification = 'readback';
      }
      return read;
    } catch (error) {
      readback.status = 'error';
      readback.result = error instanceof Error ? error.message : '无法核对原标签页回执。';
      return undefined;
    } finally {
      readback.durationMs = Date.now() - started;
    }
  }

  async read(): Promise<TabResult> {
    this.page = undefined;
    this.fields.invalidate();
    const pending = this.checkpoint.handedOffAction;
    const receipt = pending?.receipt;
    const receiptId = pending?.receiptId;
    this.checked = true;
    const result = await this.run(
      receipt && receiptId
        ? { action: 'snapshot', receipt, receiptId }
        : { action: 'snapshot', fillId: this.fields.id }
    );
    if (result.blocked || result.login || result.notExecuted) return result;
    this.page = result.text;
    if (!pending) {
      const feedback = this.submission ? '' : this.fields.observe(result);
      return { ...result, text: feedback + result.text };
    }
    if (!receiptId || !receipt || result.receiptId !== receiptId) {
      return { ...result, text: '尚未核实原操作的回执，请勿再次点击。\n' + result.text };
    }
    (this.checkpoint.handedOffReceipts ??= []).push({
      receipt,
      submit: pending.submit
    });
    delete this.checkpoint.handedOffAction;
    this.outcome = true;
    this.save();
    return { ...result, text: '原操作已核验，请勿重复提交。回执为「' + receipt + '」。\n' + result.text };
  }

  async inspect(args: Record<string, unknown>) {
    if (this.checkpoint.handedOffAction) throw new Error('前一次操作结果未知。请先读取原标签页核对回执。');
    if (!this.page) throw new Error('请先读取当前标签页，再使用其中的控件编号。');
    const { action } = args;
    if (action === 'fill_ref' || action === 'fill_fields') {
      if (this.submission) throw new Error('本轮提交已有回执，不能继续修改已提交的表单。');
      const inspection = await this.fields.inspect(args);
      return {
        ...inspection,
        dispatch: () => {
          this.page = undefined;
          return inspection.dispatch();
        }
      };
    }
    const ref = typeof args.ref === 'string' ? args.ref.replace(/^@/, '') : '';
    if (action !== 'click_ref' || !/^t[1-9]\d{0,2}$/.test(ref))
      throw new Error('请使用当前读取结果中的控件编号。');
    if (this.fields.notice || this.fields.rows.some((row) => !row.passed))
      throw new Error('还有字段未通过核对，不能点击。');
    const receipt = expectedReceipt(args.receiptText);
    if (receipt && this.checkpoint.handedOffReceipts?.some((item) => item.receipt === receipt)) {
      throw new Error('该回执已核验，已阻止重复点击。');
    }
    if (receipt && this.page.split('\n').some((line) => normalize(line) === receipt)) {
      throw new Error('回执已在点击前出现，未执行点击。');
    }
    const fillId = this.fields.id;
    const preview = await this.run({ action: 'inspect', ref, receipt, fillId });
    if (fillId && !preview.blocked && !preview.login && preview.fillId !== fillId)
      throw new Error('点击前无法核实原表单，未执行操作。');
    if (!preview.blocked && !preview.login && receipt && !preview.receiptId) {
      this.updateRequired = true;
      throw new Error(this.notice);
    }
    const submit = Boolean(receipt && preview.effect === 'submit');
    if (submit && this.submission) throw new Error('本轮提交已有回执，已阻止再次提交。');
    return {
      preview,
      detail: preview.text + '\n预期回执 ' + receipt,
      dispatch: () => this.click(ref, receipt, submit, preview)
    };
  }

  private async click(ref: string, receipt: string, submit: boolean, preview: TabResult) {
    const { proof, receiptId, fillId } = preview;
    this.page = undefined;
    this.outcome = false;
    // A lost dispatch response must not trigger another dispatch or an
    // optimistic success. A subsequent snapshot can still verify the action.
    this.checked = true;
    this.checkpoint.handedOffAction = { receipt, receiptId, submit };
    this.save('请复核已授权标签页的实际结果。');
    const result = await this.run({ action: 'click_ref', ref, proof, receipt, receiptId, fillId });
    if (result.notExecuted) {
      delete this.checkpoint.handedOffAction;
      this.save();
    } else if (!result.blocked && !result.login) this.checked = false;
    return result;
  }
}
