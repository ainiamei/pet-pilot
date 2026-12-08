import type { AppSkillDefinition, DeterministicMacroStep } from '../../shared/types';
import { containsMemorySecret } from '../memory/memoryEngine';

const slot = /\{\{\s*([a-z][\w-]{0,40})\s*\}\}/gi;

export function parameterizeMacro(steps: DeterministicMacroStep[]) {
  const parameters: NonNullable<AppSkillDefinition['parameters']> = [];
  const transformed: DeterministicMacroStep[] = [];
  for (const item of steps) {
    const prior = transformed.at(-1);
    if (item.kind === 'text' && prior?.kind === 'text' && item.window.id === prior.window.id &&
        item.window.title === prior.window.title && item.at - prior.at <= 1000 &&
        (prior.text?.length ?? 0) + (item.text?.length ?? 0) < 4000) {
      prior.text = (prior.text ?? '') + (item.text ?? '');
    } else transformed.push({ ...item });
  }
  const macroSteps = transformed.map((item): DeterministicMacroStep => {
    if (item.kind !== 'text') return item;
    const key = `text${parameters.length + 1}`;
    const text = item.text?.slice(0, 4000) ?? '';
    const label = item.semanticAnchor?.label || `输入内容 ${parameters.length + 1}`;
    parameters.push({ key, label, defaultValue: text && !containsMemorySecret(text) ? text : undefined, required: true });
    return { ...item, text: undefined, semanticAnchor: { ...item.semanticAnchor, textTemplate: `{{${key}}}` } };
  });
  return { macroSteps, parameters };
}

export function bindMacroParameters(skill: AppSkillDefinition, supplied: unknown): DeterministicMacroStep[] {
  const input = supplied && typeof supplied === 'object' && !Array.isArray(supplied) ? supplied as Record<string, unknown> : {};
  const values = new Map<string, string>();
  for (const setting of skill.parameters ?? []) {
    const requested = Object.hasOwn(input, setting.key) ? input[setting.key] : setting.defaultValue;
    if (setting.required && (typeof requested !== 'string' || !requested.trim())) throw new Error(`请填写参数「${setting.label}」。`);
    if (requested !== undefined && (typeof requested !== 'string' || requested.length > 4000 || /\u0000/.test(requested))) {
      throw new Error(`参数「${setting.label}」的文本无效。`);
    }
    values.set(setting.key, typeof requested === 'string' ? requested : '');
  }
  return (skill.macroSteps ?? []).map((step) => {
    const template = step.semanticAnchor?.textTemplate;
    if (step.kind !== 'text' || !template) return step;
    const value = template.replace(slot, (_match, key: string) => {
      if (!values.has(key)) throw new Error(`技能参数 ${key} 未定义。`);
      return values.get(key)!;
    });
    return { ...step, text: value };
  });
}

const SKILL_INVOCATION_CUE_RE = /(?:用|运行|执行|调用|走|按|重放|启动)[^，。,；;\n]{0,20}(?:技能|流程|宏|模板)|(?:技能|宏)[:：]/u;

export function matchRecordedSkillByPrompt(
  prompt: string,
  customSkills: AppSkillDefinition[] = []
): AppSkillDefinition | undefined {
  const text = prompt.trim().toLowerCase();
  if (!text || !SKILL_INVOCATION_CUE_RE.test(text)) return undefined;
  const replayable = customSkills.filter((sk) => !sk.builtin && Boolean(sk.macroSteps?.length));
  if (replayable.length === 0) return undefined;

  let best: { skill: AppSkillDefinition; score: number } | undefined;
  for (const skill of replayable) {
    let score = 0;
    const appName = (skill.appName || '').trim().toLowerCase();
    if (appName && text.includes(appName)) score += 10 + appName.length;
    for (const kw of skill.keywords || []) {
      const clean = kw.trim().toLowerCase();
      if (clean && clean.length >= 2 && text.includes(clean)) score += 5 + clean.length;
    }
    if (score > 0 && (!best || score > best.score)) {
      best = { skill, score };
    }
  }
  return best?.skill;
}
