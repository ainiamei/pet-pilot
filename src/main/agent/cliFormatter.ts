const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
};

/**
 * Renders a unified Git diff with Codex-style ANSI colors when output is a TTY
 * (or forced via `useColor: true`), returning plain text cleanly when piped.
 */
export function colorizeUnifiedDiff(diffText: string, useColor = Boolean(process.stdout?.isTTY)): string {
  if (!diffText) return '';
  if (!useColor) return diffText;

  return diffText
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git ') || line.startsWith('index ')) {
        return `${ANSI.bold}${line}${ANSI.reset}`;
      }
      if (line.startsWith('+++ ') || line.startsWith('--- ')) {
        return `${ANSI.bold}${ANSI.yellow}${line}${ANSI.reset}`;
      }
      if (line.startsWith('@@')) {
        return `${ANSI.cyan}${line}${ANSI.reset}`;
      }
      if (line.startsWith('+')) {
        return `${ANSI.green}${line}${ANSI.reset}`;
      }
      if (line.startsWith('-')) {
        return `${ANSI.red}${line}${ANSI.reset}`;
      }
      return line;
    })
    .join('\n');
}

/**
 * Formats a concise Codex-style turn telemetry footer bar for CLI/REPL output.
 */
export function formatTurnFooterBar(opts: {
  model: string;
  provider?: string;
  rounds: number;
  toolCallsCount: number;
  durationMs: number;
  totalTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
  useColor?: boolean;
}): string {
  const parts: string[] = [
    `${opts.model}${opts.provider ? ` (${opts.provider})` : ''}`,
    `${opts.rounds} 轮`,
    `${opts.toolCallsCount} 工具`,
    `${(opts.durationMs / 1000).toFixed(1)}s`
  ];
  if (opts.totalTokens && opts.totalTokens > 0) {
    const cacheTag =
      opts.cachedTokens && opts.cachedTokens > 0
        ? ` ⚡${opts.cachedTokens.toLocaleString()} cached`
        : '';
    parts.push(`${opts.totalTokens.toLocaleString()} tok${cacheTag}`);
  }
  if (opts.costUsd && opts.costUsd > 0) {
    parts.push(`$${opts.costUsd.toFixed(4)}`);
  }
  const line = `[ ${parts.join(' · ')} ]`;
  const useColor = opts.useColor ?? Boolean(process.stdout?.isTTY);
  return useColor ? `${ANSI.dim}${line}${ANSI.reset}` : line;
}
