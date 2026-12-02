import React, { useMemo, useState } from 'react';
import type { PreviewArtifact } from './RichMarkdownView';

function buildArtifactSrcDoc(artifact: PreviewArtifact): string {
  if (artifact.lang === 'html') {
    return artifact.code;
  }

  if (artifact.lang === 'svg') {
    return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"/><style>body{margin:0;padding:16px;display:flex;justify-content:center;align-items:center;min-height:92vh;background:#0f172a;color:#e2e8f0;font-family:sans-serif}svg{max-width:100%;height:auto}</style></head>
<body>${artifact.code}</body>
</html>`;
  }

  // Mermaid live diagram wrapper
  const escapedMermaid = artifact.code
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8"/>
<style>
  body { margin: 0; padding: 16px; background: #0f172a; color: #e2e8f0; font-family: -apple-system, sans-serif; }
  .mermaid { background: #1e293b; border-radius: 10px; padding: 14px; overflow-x: auto; }
</style>
</head>
<body>
  <pre class="mermaid">${escapedMermaid}</pre>
  <script type="module">
    import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
    mermaid.initialize({ startOnLoad: true, theme: 'dark' });
  </script>
</body>
</html>`;
}

export const ArtifactSandboxPane: React.FC<{
  artifact: PreviewArtifact | null;
  onNotify: (msg: string) => void;
}> = ({ artifact, onNotify }) => {
  const [reloadKey, setReloadKey] = useState(0);

  if (!artifact) {
    return (
      <div style={{ color: '#64748b', textAlign: 'center', marginTop: 40, fontSize: 12, padding: '0 12px' }}>
        🎨 当回答中包含 HTML 网页、数据看板、SVG 矢量图或 Mermaid 流程图时，点击代码块右上角「🎨 在预览舱运行」即可在此处实时渲染交互！
      </div>
    );
  }

  const srcDoc = buildArtifactSrcDoc(artifact);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 8 }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          background: '#0b1120',
          padding: '6px 10px',
          borderRadius: 8,
          border: '1px solid rgba(56, 189, 248, 0.25)'
        }}
      >
        <strong style={{ fontSize: 12, color: '#6ee7b7' }}>🎨 {artifact.title}</strong>
        <div style={{ display: 'flex', gap: 6 }}>
          <button
            type="button"
            className="btn btn-ghost"
            style={{ padding: '2px 8px', fontSize: 11 }}
            onClick={() => setReloadKey((k) => k + 1)}
          >
            🔄 刷新
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ padding: '2px 8px', fontSize: 11 }}
            onClick={async () => {
              const ext = artifact.lang === 'svg' ? 'svg' : 'html';
              const content = ext === 'svg' ? artifact.code : srcDoc;
              const res = await window.pilotAPI?.saveArtifactFile({
                title: artifact.title,
                content,
                ext
              });
              if (res?.ok) onNotify(`💾 已保存至 ${res.filePath}`);
            }}
          >
            💾 保存文件
          </button>
        </div>
      </div>

      <iframe
        key={reloadKey}
        title={artifact.title}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={{
          flex: 1,
          minHeight: 360,
          width: '100%',
          border: '1px solid rgba(148, 163, 184, 0.22)',
          borderRadius: 10,
          background: '#fff'
        }}
      />
    </div>
  );
};

interface DiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
}

function computeLineDiff(before: string, after: string): DiffLine[] {
  const a = (before || '').split('\n').slice(0, 80);
  const b = (after || '').split('\n').slice(0, 80);
  if (!before) {
    return b.map((line) => ({ kind: 'add', text: line }));
  }

  // LCS matrix over capped lines for crisp red/green unified diff
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: 'del', text: a[i] });
      i++;
    } else {
      out.push({ kind: 'add', text: b[j] });
      j++;
    }
  }
  while (i < m) out.push({ kind: 'del', text: a[i++] });
  while (j < n) out.push({ kind: 'add', text: b[j++] });
  return out;
}

export const UnifiedDiffBlock: React.FC<{ before: string; after: string }> = ({
  before,
  after
}) => {
  const lines = useMemo(() => computeLineDiff(before, after), [before, after]);

  return (
    <div
      style={{
        marginTop: 6,
        borderRadius: 6,
        overflowX: 'auto',
        maxHeight: 210,
        overflowY: 'auto',
        background: '#090d16',
        border: '1px solid rgba(148,163,184,0.16)',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 11
      }}
    >
      {lines.map((ln, idx) => {
        const bg =
          ln.kind === 'add'
            ? 'rgba(16, 185, 129, 0.16)'
            : ln.kind === 'del'
              ? 'rgba(239, 68, 68, 0.16)'
              : 'transparent';
        const color =
          ln.kind === 'add' ? '#86efac' : ln.kind === 'del' ? '#fca5a5' : '#94a3b8';
        const prefix = ln.kind === 'add' ? '+ ' : ln.kind === 'del' ? '- ' : '  ';
        return (
          <div
            key={idx}
            style={{
              background: bg,
              color,
              padding: '1px 8px',
              whiteSpace: 'pre'
            }}
          >
            {prefix}
            {ln.text}
          </div>
        );
      })}
    </div>
  );
};
