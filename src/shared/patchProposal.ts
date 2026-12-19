import type { ChatMessage } from './types';

export function extractPatchBlockFromMessage(msg: ChatMessage): string | null {
  // An applied tool call is evidence, not a proposal. Never offer to run it a second time.
  if (
    msg.role !== 'assistant' ||
    msg.inherited ||
    msg.patchApplied ||
    msg.runStatus === 'running' ||
    msg.toolCalls?.some((call) => call.name === 'apply_patch' && !call.args?.dryRun)
  )
    return null;
  const fromTool = msg.toolCalls?.find(
    (tc) => tc.name === 'apply_patch' && typeof tc.args?.patch === 'string'
  );
  if (fromTool && typeof fromTool.args?.patch === 'string' && fromTool.args.patch.trim()) {
    return fromTool.args.patch;
  }
  const text = String(msg.content || '');
  const codexMatch = /\*\*\* Begin Patch[\s\S]*?\*\*\* End Patch/.exec(text);
  if (codexMatch) return codexMatch[0];
  const fencedDiff = /```(?:diff|patch)\s*\n([\s\S]*?)```/i.exec(text);
  if (fencedDiff && /(?:^|\n)@@\s/.test(fencedDiff[1])) return fencedDiff[1].trim();
  return null;
}
