import type { LLMToolSpec } from './modelRouter';

export interface ContextSection {
  id: string;
  priority: 1 | 2 | 3 | 4;
  content: string;
  required?: boolean;
  /** Optional tighter character cap when running on compact local 4B models */
  localMaxChars?: number;
}

export interface PackedPromptResult {
  prompt: string;
  usedTokens: number;
  maxTokens: number;
  droppedIds: string[];
  trimmedIds: string[];
}

/**
 * Fast CJK + Latin token estimator:
 * - CJK / full-width chars ≈ 0.72 tokens/char
 * - ASCII / Latin chars ≈ 0.27 tokens/char
 */
export function estimateTokens(text: string): number {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff || (code >= 0xf900 && code <= 0xffff)) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.72 + other * 0.27);
}

function truncateToTokenBudget(text: string, budgetTokens: number): string {
  if (budgetTokens <= 20) return '';
  if (estimateTokens(text) <= budgetTokens) return text;
  // Estimate average tokens per char for this string
  const totalTok = Math.max(1, estimateTokens(text));
  const targetChars = Math.max(40, Math.floor((text.length * (budgetTokens - 6)) / totalTok));
  return text.slice(0, targetChars).trimEnd() + '…';
}

/**
 * Packs prioritized system-prompt sections into a strict token budget
 * while preserving their natural display order in the final prompt.
 */
export function packSystemPromptSections(
  sections: ContextSection[],
  maxTokens: number,
  opts?: { isLocalCompact?: boolean }
): PackedPromptResult {
  const nonEmpty = sections
    .map((sec, index) => {
      let text = String(sec.content || '').trim();
      let trimmed = false;
      if (opts?.isLocalCompact && sec.localMaxChars && text.length > sec.localMaxChars) {
        text = text.slice(0, sec.localMaxChars).trimEnd() + '…';
        trimmed = true;
      }
      return { ...sec, content: text, index, preTrimmed: trimmed };
    })
    .filter((s) => s.content.length > 0);

  const selected = new Map<number, string>();
  const droppedIds: string[] = [];
  const trimmedIds = new Set<string>();
  let usedTokens = 0;

  // Order of admission: required first, then priority 1 -> 4, preserving source order within each tier
  const ranked = [...nonEmpty].sort((a, b) => {
    if (Boolean(a.required) !== Boolean(b.required)) return a.required ? -1 : 1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.index - b.index;
  });

  for (const sec of ranked) {
    if (sec.preTrimmed) trimmedIds.add(sec.id);
    const tok = estimateTokens(sec.content);
    if (sec.required) {
      selected.set(sec.index, sec.content);
      usedTokens += tok;
      continue;
    }
    const remaining = maxTokens - usedTokens;
    if (remaining <= 24) {
      droppedIds.push(sec.id);
      continue;
    }
    if (tok <= remaining) {
      selected.set(sec.index, sec.content);
      usedTokens += tok;
    } else if (remaining >= 80 && sec.priority <= 3) {
      const clipped = truncateToTokenBudget(sec.content, remaining);
      if (clipped) {
        selected.set(sec.index, clipped);
        usedTokens += estimateTokens(clipped);
        trimmedIds.add(sec.id);
      } else {
        droppedIds.push(sec.id);
      }
    } else {
      droppedIds.push(sec.id);
    }
  }

  const orderedParts = nonEmpty
    .filter((s) => selected.has(s.index))
    .map((s) => selected.get(s.index)!);

  const prompt = orderedParts.join('\n');
  return {
    prompt,
    usedTokens: estimateTokens(prompt),
    maxTokens,
    droppedIds,
    trimmedIds: Array.from(trimmedIds)
  };
}

function slimText(raw: unknown, maxChars: number): string {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  // Cut cleanly at first sentence boundary if within range
  const firstBreak = s.search(/[。；;！!]/);
  if (firstBreak > 12 && firstBreak <= maxChars) {
    return s.slice(0, firstBreak + 1);
  }
  return s.slice(0, maxChars - 1).trimEnd() + '…';
}

function slimSchemaNode(node: any, maxParamDescChars: number, depth = 0): any {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 4) return node;
  const out: Record<string, unknown> = {};
  const hasEnum = Array.isArray(node.enum) && node.enum.length > 0;
  for (const [k, v] of Object.entries(node)) {
    if (k === 'description' && typeof v === 'string') {
      // Enum properties are self-describing to 4B models; skip verbose prose on them
      if (depth > 0 && hasEnum) continue;
      out[k] = slimText(v, maxParamDescChars);
    } else if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, any>)) {
        props[pk] = slimSchemaNode(pv, maxParamDescChars, depth + 1);
      }
      out[k] = props;
    } else if (k === 'items' && v && typeof v === 'object') {
      out[k] = slimSchemaNode(v, maxParamDescChars, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Compresses verbose JSON Schema descriptions for compact local 4B models
 * while keeping every tool name, property key, type, enum, and required array 100% intact.
 */
export function compactToolSpecsForLocalModel(
  tools: LLMToolSpec[],
  maxDescChars = 56,
  maxParamDescChars = 20
): LLMToolSpec[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.function.name,
      description: slimText(tool.function.description, maxDescChars),
      parameters: slimSchemaNode(tool.function.parameters, maxParamDescChars)
    }
  }));
}
