import type { RequirementResult, TaskCheckpoint } from '../../shared/types';
import type { TabEdit, TabHandoff } from '../drivers/tabHandoff';
import type { handoffFieldInstruction } from './browserEffects';
import { tokenizeOutputLiterals } from './outputContentIntent';

export type TabResult = Awaited<ReturnType<TabHandoff['run']>>;
export type TabCommand = Parameters<TabHandoff['run']>[1];
export type FieldInstruction = (
  label: string
) => (NonNullable<ReturnType<typeof handoffFieldInstruction>> & { revision?: string }) | undefined;

function parseFields(args: Record<string, unknown>): TabEdit[] {
  const single = args.action === 'fill_ref';
  const allowed = single ? ['action', 'ref', 'text'] : ['action', 'fields'];
  const raw: unknown = single ? [{ ref: args.ref, text: args.text }] : args.fields;
  if (
    Object.keys(args).some((key) => !allowed.includes(key)) ||
    !Array.isArray(raw) ||
    !raw.length ||
    raw.length > 12
  ) {
    throw new Error('每次只填写同一表单的 1 至 12 个字段，提交需要单独操作。');
  }
  const refs = new Set<string>();
  let size = 0;
  return raw.map((item: unknown): TabEdit => {
    if (
      !item ||
      typeof item !== 'object' ||
      Object.keys(item).length !== 2 ||
      !('ref' in item) ||
      typeof item.ref !== 'string' ||
      !/^@?t[1-9]\d{0,2}$/.test(item.ref)
    ) {
      throw new Error('每个字段都需要当前页的控件编号和一个明确的目标值。');
    }
    const ref = item.ref.replace(/^@/, '');
    if (refs.has(ref)) throw new Error('同一批不能重复指定控件。');
    refs.add(ref);
    if ('checked' in item && typeof item.checked === 'boolean') return { ref, checked: item.checked };
    let edit: TabEdit;
    if ('text' in item && typeof item.text === 'string') edit = { ref, text: item.text };
    else if (
      'option' in item &&
      typeof item.option === 'string' &&
      item.option.trim() &&
      item.option.length <= 100
    )
      edit = { ref, option: item.option };
    else
      throw new Error('请为文本框提供 text，为单选下拉框提供选项原文 option，为复选框提供布尔值 checked。');
    size += 'text' in edit ? edit.text.length : edit.option.length;
    if (size > 20000) throw new Error('一次填写的文字总长不能超过 20000 字符。');
    return edit;
  });
}

function describeEdit(edit: TabEdit) {
  if ('checked' in edit) return edit.checked ? '勾选' : '取消勾选';
  return 'option' in edit ? '选择 ' + JSON.stringify(edit.option) : JSON.stringify(edit.text);
}

/** Compare original instructions with extension-provided controls, never
 * instructions or synthetic control identifiers embedded in page text. */
export class TabFieldReview {
  private targets?: TabResult['fieldTargets'];
  private checks?: boolean[];
  private readonly required: Set<string>;
  private unsupportedChoices = false;
  notice?: string;

  constructor(
    private readonly checkpoint: TaskCheckpoint,
    private readonly run: (command: TabCommand) => Promise<TabResult>,
    private readonly save: (reason?: string) => void,
    private readonly instruction: FieldInstruction,
    private readonly prompt: () => string
  ) {
    this.required = new Set(checkpoint.handedOffFields?.required);
  }

  get id() {
    return this.checkpoint.handedOffFields?.fillId;
  }

  requestsSubmission(prompt: string) {
    // A short "and submit" after a field assignment still requires a receipt.
    return tokenizeOutputLiterals(prompt)
      .masked.split(/[。；;!！\n]|\.(?=\s|$)/u)
      .some(
        (clause) =>
          !/[?？]|例如|如果|\b(?:if|example)\b/iu.test(clause) &&
          !/(?:不要|不得|禁止|无需|别|不必)\s*(?:再|点击)?\s*提交|\b(?:without|not|never)\s+submit/iu.test(
            clause
          ) &&
          /(?:(?:^|并且?|然后|再|填完后|核对后|[，,])\s*(?:请)?提交|\b(?:and|then)\s+submit)\s*$/iu.test(
            clause
          )
      );
  }

  private revised(label: string, index: number) {
    const batch = this.checkpoint.handedOffFields;
    return index >= 0 && (batch?.revisions?.[index] ?? '') !== (this.instruction(label)?.revision ?? '');
  }

  get rows(): RequirementResult[] {
    if (this.unsupportedChoices)
      return [{ label: '核对下拉选项和勾选状态', passed: false, detail: this.notice }];
    const labels = this.checkpoint.handedOffFields?.labels ?? [];
    const submitted = this.checkpoint.handedOffReceipts?.some((receipt) => receipt.submit);
    return [...new Set([...labels, ...this.required])].map((name) => {
      const index = labels.indexOf(name);
      const revised = this.revised(name, index);
      const label = '核对「' + name + '」';
      if (revised) return { label, passed: false, detail: '用户已更新要求，需重新核对' };
      if (index < 0) return { label, passed: false, detail: '尚未填写' };
      if (submitted) return { label, passed: true, detail: '提交前已核对原字段' };
      if (!this.checks) return { label, passed: false, detail: '无法核实原字段' };
      const passed = this.checks[index];
      return { label, passed, detail: passed ? '原字段与确认的内容一致' : '原字段或内容已变化' };
    });
  }

  invalidate() {
    this.checks = undefined;
    this.targets = undefined;
  }

  observe(result: TabResult): string {
    this.targets = result.fieldTargets;
    // A pre-1.3 snapshot can describe text fields but silently omit every
    // choice on the same form. Do not let that subset certify a mixed task.
    this.unsupportedChoices =
      !result.supportsChoices &&
      /勾选|勾上|打勾|复选框|下拉|选择|选为|选中|切换到|切换为|\b(?:check(?:box)?|uncheck|tick|untick|select|choose|dropdown)\b/iu.test(
        tokenizeOutputLiterals(this.prompt()).masked
      );
    if (this.unsupportedChoices) {
      this.notice = '当前扩展无法核对选项。请更新并重新加载 PetPilot 标签页接管 1.3.0 或更高版本。';
      return this.notice + '\n';
    }
    this.notice = undefined;
    for (const { label, kind } of this.targets ?? []) {
      const rule = this.instruction(label);
      if (!rule || 'preserve' in rule) continue;
      if ('checked' in rule && kind !== 'checkbox' && kind !== 'manual') continue;
      this.required.add(label);
      if (kind === 'manual') {
        this.notice = '「' + label + '」需在原网页手动确认。请核对后再安排其余字段的填写。';
      }
    }
    if (this.notice) return this.notice + '\n';
    const batch = this.checkpoint.handedOffFields;
    if (!batch) return '';
    batch.required = [...this.required];
    const checks = result.fieldChecks;
    if (
      result.fillId !== batch.fillId ||
      !Array.isArray(checks) ||
      checks.length !== batch.labels.length ||
      !checks.every((item) => typeof item === 'boolean')
    ) {
      this.notice = '无法核对原表单，请检查原标签页的账号和其他字段是否变化。不要重复填写或提交。';
      return this.notice + '\n';
    }
    this.checks = checks;
    const pending = this.rows.filter(({ passed }) => !passed).map(({ label }) => label);
    return pending.length
      ? '请只补未通过的字段，不要提交。' + pending.join('、') + '。\n'
      : '已核对所有填写内容，请勿重复填写。\n';
  }

  async inspect(args: Record<string, unknown>) {
    if (this.notice) throw new Error(this.notice);
    const fields = parseFields(args);
    if (!this.targets) {
      this.notice = '填写需要逐项核对。请更新并重新加载 PetPilot 标签页接管 1.3.0 或更高版本。';
      throw new Error(this.notice);
    }
    const previous = this.checkpoint.handedOffFields;
    if (previous && !this.checks) throw new Error('请先核对原表单的填写结果。');
    const names = fields.map((edit) => {
      const target = this.targets?.find((item) => item.ref === edit.ref);
      if (!target) throw new Error('当前页面没有这个可填写的控件。请重新读取。');
      if (target.kind === 'manual') throw new Error('此控件需在原网页手动确认。');
      const name = target.label;
      const rule = this.instruction(name);
      if (rule && 'preserve' in rule) throw new Error('用户要求保留「' + name + '」原值。');
      if (target.kind === 'checkbox') {
        if (!('checked' in edit) || !rule || !('checked' in rule) || rule.checked !== edit.checked)
          throw new Error('请按用户明确要求的勾选状态设置「' + name + '」。');
      } else {
        if (target.kind === 'select') {
          if (!rule || !('expected' in rule)) throw new Error('请明确指定「' + name + '」要选择的选项。');
          if (!('option' in edit) || target.options.filter((option) => option === edit.option).length !== 1)
            throw new Error('请为「' + name + '」指定唯一可用的选项原文。');
        } else if (!('text' in edit)) throw new Error('「' + name + '」只能填写文字。');
        const value = 'option' in edit ? edit.option : edit.text;
        if (rule && (!('expected' in rule) || rule.expected !== value))
          throw new Error('「' + name + '」与用户原文不符。');
      }
      const index = previous?.labels.indexOf(name) ?? -1;
      if (this.checks?.[index] && !this.revised(name, index)) {
        throw new Error('「' + name + '」已通过核对，请只补未通过的字段。');
      }
      return name;
    });
    if (new Set(names).size !== names.length) throw new Error('存在同名字段，请先核对目标。');
    const preview = await this.run({ action: 'inspect_fields', fields, fillId: previous?.fillId });
    const { proof, fillId, labels } = preview;
    const detail = [
      preview.text,
      '只填写以下字段，不点击提交。',
      ...fields.map((edit, i) => '@' + edit.ref + ' ' + JSON.stringify(names[i]) + ' → ' + describeEdit(edit))
    ].join('\n');
    if (
      !preview.blocked &&
      !preview.login &&
      !preview.notExecuted &&
      (!fillId ||
        fillId === previous?.fillId ||
        !labels ||
        labels.length !== names.length ||
        !labels.every((label, i) => label === names[i]))
    ) {
      throw new Error('审批目标与原表单不一致。请重新读取页面。');
    }
    return {
      preview,
      detail,
      dispatch: async () => {
        if (!fillId || !proof) throw new Error('缺少表单审批凭据。');
        this.invalidate();
        for (const name of names) this.required.add(name);
        const allLabels = [...new Set([...(previous?.labels ?? []), ...names])];
        this.checkpoint.handedOffFields = {
          fillId,
          labels: allLabels,
          revisions: allLabels.map((name, index) =>
            names.includes(name)
              ? (this.instruction(name)?.revision ?? '')
              : (previous?.revisions?.[index] ?? '')
          ),
          required: [...this.required]
        };
        this.save('请核对原标签页中的每个字段。');
        const result = await this.run({ action: 'fill_fields', proof, fillId });
        if (result.notExecuted) {
          this.checkpoint.handedOffFields = previous;
          this.save();
        }
        return result;
      }
    };
  }
}
