import type { AIModelConfig } from '../../shared/types';

export interface ScreenLocation {
  found: boolean;
  ambiguous?: boolean;
  markId?: number;
  u: number;
  v: number;
  confidence?: number;
  needsZoom?: boolean;
  reason: string;
}

export function independentGrounder(config: AIModelConfig): { config: AIModelConfig; model: string } | undefined {
  const provider = config.grounderProvider;
  if (provider !== 'openai' && provider !== 'ollama') return;
  const model = config.grounderModel?.trim();
  const baseUrl = config.grounderBaseUrl?.trim() ?? '';
  if (!model || (provider === 'openai' && !baseUrl)) throw new Error('请为独立视觉定位模型填写模型名称和接口地址。');
  return { config: { ...config, provider, baseUrl, apiKey: config.grounderApiKey ?? '', workspaceId: undefined }, model };
}

export function parseScreenLocation(text: string, allowMarks: boolean): ScreenLocation | undefined {
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  let value: Record<string, unknown> | undefined;
  if (json) {
    try { value = JSON.parse(json); } catch { return; }
  }
  const reason = typeof value?.reason === 'string' ? value.reason : '';
  if (value?.found === false) return { found: false, u: 0, v: 0, reason };
  const confidence = typeof value?.confidence === 'number' && value.confidence >= 0 && value.confidence <= 1
    ? value.confidence : undefined;
  const needsZoom = value?.needsZoom === true;
  if (allowMarks && value?.found === true && typeof value.markId === 'number' &&
      Number.isInteger(value.markId) && value.markId > 0 && !needsZoom && !(confidence !== undefined && confidence < 0.82)) {
    return { found: true, markId: value.markId, u: 0, v: 0, confidence, reason };
  }

  const boxedClick = text.match(/(?:^|\n)(?:Action:\s*)?click\(start_box=['"](?:<\|box_start\|>)?\(\s*(\d{1,4})\s*,\s*(\d{1,4})\s*\)(?:<\|box_end\|>)?['"]\)\s*$/i);
  let coordinates = value?.point ?? value?.bbox_2d ?? value?.bbox;
  if (boxedClick && !value) coordinates = [Number(boxedClick[1]), Number(boxedClick[2])];
  if (!coordinates && !value && /^\s*\[\s*\d{1,4}\s*,\s*\d{1,4}\s*\]\s*$/.test(text)) coordinates = JSON.parse(text);
  const result = coordinates ?? [value?.u, value?.v];
  if (!Array.isArray(result) || ![2, 4].includes(result.length) ||
      !result.every((number) => typeof number === 'number' && Number.isFinite(number) && number >= 0 && number <= 1000)) return;
  const [x1, y1, x2 = x1, y2 = y1] = result;
  if (x2 < x1 || y2 < y1) return;
  return { found: true, u: (x1 + x2) / 2, v: (y1 + y2) / 2, confidence, needsZoom, reason };
}
