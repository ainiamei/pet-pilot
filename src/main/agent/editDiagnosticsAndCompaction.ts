import * as fs from 'fs';
import * as path from 'path';
import { getCodeDiagnostics } from './codeDiagnostics';

const AUTO_DIAG_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.py', '.swift'
]);

/**
 * Automatically runs fast compiler/syntax diagnostics on freshly written/patched source files.
 * Returns a concise inline feedback suffix to attach directly to edit/patch tool results.
 */
export function runPostEditAutoDiagnostics(workspaceDir: string, touchedFiles: string[]): string {
  if (!workspaceDir || !Array.isArray(touchedFiles) || touchedFiles.length === 0) return '';
  const root = path.resolve(workspaceDir);
  const eligible: string[] = [];

  for (const fp of touchedFiles.slice(0, 10)) {
    if (!fp) continue;
    const abs = path.resolve(root, fp);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const ext = path.extname(abs).toLowerCase();
    if (!AUTO_DIAG_EXTS.has(ext)) continue;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    if (!eligible.includes(rel)) eligible.push(rel);
  }

  if (eligible.length === 0) return '';

  try {
    const diag = getCodeDiagnostics(root, eligible);
    if (diag.totalErrors === 0 && diag.totalWarnings === 0) {
      return `\n[⚡ 改后实时诊断：${eligible.length} 个文件 0 错误 (${diag.durationMs}ms)]`;
    }
    const topItems = diag.items
      .slice(0, 12)
      .map((i) => `  - [${i.severity.toUpperCase()} ${i.code}] ${i.file}:${i.line}:${i.column} · ${i.message}`);
    const more = diag.items.length > 12 ? `\n  ...（其余 ${diag.items.length - 12} 条诊断已省略）` : '';
    return `\n\n【⚡ 改后实时诊断发现 ${diag.totalErrors} 错误 / ${diag.totalWarnings} 警告（请立即顺手修复）】\n${topItems.join('\n')}${more}`;
  } catch {
    return '';
  }
}

export function compactOldToolResult(
  content: string,
  opts?: { keepHeadChars?: number; keepTailChars?: number; minCompactChars?: number }
): { text: string; compacted: boolean; savedChars: number } {
  const minChars = opts?.minCompactChars ?? 1200;
  if (!content || content.length <= minChars) {
    return { text: content, compacted: false, savedChars: 0 };
  }
  const headLen = opts?.keepHeadChars ?? 320;
  const tailLen = opts?.keepTailChars ?? 280;
  if (content.length <= headLen + tailLen + 120) {
    return { text: content, compacted: false, savedChars: 0 };
  }
  const omitted = content.length - headLen - tailLen;
  const compacted = [
    content.slice(0, headLen).trimEnd(),
    `\n... [已微压缩早期工具输出：省略 ${omitted} 字符 / 原长 ${content.length} 字符；如需完整细节可重新读取] ...\n`,
    content.slice(content.length - tailLen).trimStart()
  ].join('');
  return {
    text: compacted,
    compacted: true,
    savedChars: Math.max(0, content.length - compacted.length)
  };
}

/**
 * Time-decayed micro-compaction for long multi-step tool histories:
 * - Preserves the most recent `keepRecentToolCount` tool results in full.
 * - Deduplicates identical older tool outputs (> 600 chars).
 * - Head+tail micro-compacts older large tool outputs (> `minCompactChars`), cutting long-session tokens by 40%–65%.
 */
export function applyMicroCompactionToMessages(
  rawMessages: Record<string, any>[],
  opts?: { keepRecentToolCount?: number; minCompactChars?: number; keepHeadChars?: number; keepTailChars?: number }
): { messages: Record<string, any>[]; compactedCount: number; savedChars: number } {
  const keepRecent = opts?.keepRecentToolCount ?? 4;
  const seenToolResults = new Set<string>();
  const result = new Array<Record<string, any>>(rawMessages.length);
  let seenToolCount = 0;
  let compactedCount = 0;
  let savedChars = 0;

  for (let i = rawMessages.length - 1; i >= 0; i--) {
    const msg = rawMessages[i];
    if (msg?.role === 'tool' && typeof msg.content === 'string') {
      seenToolCount++;
      if (msg.content.length > 600 && seenToolResults.has(msg.content)) {
        const replacement = '[与后续一条工具结果完全相同，已折叠。请参考后续保留的正文。]';
        savedChars += Math.max(0, msg.content.length - replacement.length);
        compactedCount++;
        result[i] = { ...msg, content: replacement };
        continue;
      }
      if (msg.content.length > 600) seenToolResults.add(msg.content);

      if (seenToolCount > keepRecent) {
        const c = compactOldToolResult(msg.content, opts);
        if (c.compacted) {
          compactedCount++;
          savedChars += c.savedChars;
          result[i] = { ...msg, content: c.text };
          continue;
        }
      }
    }
    result[i] = msg;
  }

  return { messages: result, compactedCount, savedChars };
}
