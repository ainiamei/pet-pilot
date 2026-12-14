import { createHash } from 'node:crypto';
import type { AIModelConfig } from '../../shared/types';
import { modelBaseUrl } from './modelTransport';

const unavailable = new Map<string, number>();

function providerKey(config: AIModelConfig): string | undefined {
  if (config.provider !== 'ollama' && !config.apiKey?.trim()) return;
  if (!['openai', 'openai_responses', 'ollama', 'anthropic', 'gemini'].includes(config.provider)) return;
  try {
    return createHash('sha256').update(JSON.stringify([
      config.provider, modelBaseUrl(config).href, config.apiKey?.trim() ?? '', config.workspaceId ?? '',
      config.provider === 'ollama' ? config.mainModel ?? '' : ''
    ])).digest('hex');
  } catch {
    return;
  }
}

export function providerUnavailable(config: AIModelConfig): boolean {
  const key = providerKey(config);
  if (!key) return false;
  const expires = unavailable.get(key);
  if (expires && expires > Date.now()) return true;
  unavailable.delete(key);
  return false;
}

export function markProviderUnavailable(config: AIModelConfig, failure: unknown): boolean {
  const error = failure as { transportFailure?: boolean; quotaExhausted?: boolean; streamInterrupted?: boolean; status?: number } | undefined;
  const ollamaMissingModel = config.provider === 'ollama' && Number(error?.status) === 404;
  const delay = error?.quotaExhausted || ollamaMissingModel ? 180_000
    : error?.transportFailure || error?.streamInterrupted || Number(error?.status) >= 500 ? 20_000 : 0;
  const key = delay ? providerKey(config) : undefined;
  if (!key) return false;
  unavailable.delete(key);
  unavailable.set(key, Date.now() + delay);
  if (unavailable.size > 64) unavailable.delete(unavailable.keys().next().value!);
  return true;
}

export function clearProviderFailure(config: AIModelConfig): void {
  const key = providerKey(config);
  if (key) unavailable.delete(key);
}
