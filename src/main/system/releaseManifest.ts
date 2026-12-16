export interface ReleaseArtifactMeta {
  kind: 'lite' | 'offline';
  filename: string;
  sizeBytes: number;
  sha256: string;
  label: string;
  subtitle: string;
  recommended?: boolean;
}

export interface ReleaseManifestInput {
  version: string;
  baseUrl: string;
  releaseDateIso?: string;
  artifacts: ReleaseArtifactMeta[];
}

export function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function buildSha256SumsText(artifacts: ReleaseArtifactMeta[]): string {
  return `${artifacts.map((a) => `${a.sha256}  ${a.filename}`).join('\n')}\n`;
}

/**
 * Generates an electron-updater compatible `latest-mac.yml` manifest
 * referencing the primary release artifact (prefers Lite DMG for fast auto-updates,
 * falling back to the first available artifact).
 */
export function buildLatestMacYml(input: ReleaseManifestInput): string {
  const primary =
    input.artifacts.find((a) => a.kind === 'lite') ||
    input.artifacts[0];
  if (!primary) {
    throw new Error('At least one release artifact is required to generate latest-mac.yml');
  }
  const releaseDate = input.releaseDateIso || new Date().toISOString();
  const lines: string[] = [
    `version: ${input.version}`,
    'files:'
  ];
  for (const a of input.artifacts) {
    const sha512Placeholder = Buffer.from(a.sha256, 'hex').toString('base64');
    lines.push(`  - url: ${a.filename}`);
    lines.push(`    sha512: ${sha512Placeholder}`);
    lines.push(`    size: ${a.sizeBytes}`);
  }
  lines.push(`path: ${primary.filename}`);
  lines.push(`sha512: ${Buffer.from(primary.sha256, 'hex').toString('base64')}`);
  lines.push(`releaseDate: '${releaseDate}'`);
  return `${lines.join('\n')}\n`;
}

/**
 * Generates an electron-updater compatible Windows `latest.yml` manifest
 * (prefers NSIS/EXE or Lite artifact, falling back to first available).
 */
export function buildLatestWinYml(input: ReleaseManifestInput): string {
  const primary =
    input.artifacts.find((a) => /\.exe$/i.test(a.filename) && a.kind === 'lite') ||
    input.artifacts.find((a) => /\.exe$/i.test(a.filename)) ||
    input.artifacts.find((a) => a.kind === 'lite') ||
    input.artifacts[0];
  if (!primary) {
    throw new Error('At least one release artifact is required to generate latest.yml');
  }
  const releaseDate = input.releaseDateIso || new Date().toISOString();
  const lines: string[] = [
    `version: ${input.version}`,
    'files:'
  ];
  for (const a of input.artifacts) {
    const sha512B64 = Buffer.from(a.sha256, 'hex').toString('base64');
    lines.push(`  - url: ${a.filename}`);
    lines.push(`    sha512: ${sha512B64}`);
    lines.push(`    size: ${a.sizeBytes}`);
  }
  lines.push(`path: ${primary.filename}`);
  lines.push(`sha512: ${Buffer.from(primary.sha256, 'hex').toString('base64')}`);
  lines.push(`releaseDate: '${releaseDate}'`);
  return `${lines.join('\n')}\n`;
}

/**
 * Generates an in-app auto-updater JSON manifest (`release.json`) consumed by
 * `AppUpdaterManager` and CLI release tooling.
 */
export function buildReleaseJson(input: ReleaseManifestInput): string {
  const baseUrl = input.baseUrl.replace(/\/+$/, '');
  const primary =
    input.artifacts.find((a) => a.kind === 'lite') ||
    input.artifacts[0];
  if (!primary) {
    throw new Error('At least one release artifact is required to generate release.json');
  }
  const releaseDate = input.releaseDateIso || new Date().toISOString();
  const payload = {
    version: input.version,
    releaseDate,
    downloadUrl: `${baseUrl}/${encodeURIComponent(primary.filename)}`,
    landingUrl: `${baseUrl}/`,
    notes: `PetPilot v${input.version} 官方发布包（包含 ${input.artifacts.map((a) => a.label).join(' / ')}，支持 HTTP Range 断点续传）。`,
    artifacts: input.artifacts.map((a) => ({
      kind: a.kind,
      filename: a.filename,
      url: `${baseUrl}/${encodeURIComponent(a.filename)}`,
      sizeBytes: a.sizeBytes,
      sha256: a.sha256,
      label: a.label,
      recommended: Boolean(a.recommended)
    }))
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function escapeHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Generates a responsive, self-contained HTML download landing page supporting
 * both Lite (~150 MB) and Full Offline (3.8 GB) macOS DMG installers, copyable SHA-256
 * checksums, curl resume commands, and macOS Gatekeeper first-launch instructions.
 */
export function buildReleaseDownloadHtml(input: ReleaseManifestInput): string {
  const baseUrl = input.baseUrl.replace(/\/+$/, '');
  const releaseDate = (input.releaseDateIso || new Date().toISOString()).slice(0, 10);

  const cardsHtml = input.artifacts
    .map((a) => {
      const badge = a.recommended
        ? '<span class="badge badge-rec">推荐 · 秒级下载</span>'
        : '<span class="badge">完全离线</span>';
      const downloadUrl = `${baseUrl}/${encodeURIComponent(a.filename)}`;
      return `
      <div class="pkg-card ${a.recommended ? 'pkg-rec' : ''}">
        <div class="pkg-head">
          <h2>${escapeHtml(a.label)} ${badge}</h2>
          <div class="meta">${escapeHtml(a.subtitle)} · ${formatHumanBytes(a.sizeBytes)} (${a.sizeBytes.toLocaleString()} bytes)</div>
        </div>
        <div class="actions">
          <a class="btn ${a.recommended ? 'btn-primary' : 'btn-secondary'}" href="./${encodeURIComponent(a.filename)}" download>⬇ 下载 ${escapeHtml(a.filename)}</a>
        </div>
        <div class="hash-row"><strong>SHA-256：</strong><code>${escapeHtml(a.sha256)}</code></div>
        <pre>curl -C - -L -O ${escapeHtml(downloadUrl)}</pre>
      </div>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>PetPilot（灵爪助手）v${escapeHtml(input.version)} 下载中心</title>
  <style>
    :root { --bg: #f8fafc; --card: #ffffff; --border: #e2e8f0; --text: #0f172a; --muted: #64748b; --accent: #2563eb; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); max-width: 820px; margin: 40px auto; padding: 0 20px 60px; line-height: 1.65; }
    .hero { margin-bottom: 24px; }
    .hero h1 { margin: 0 0 6px; font-size: 28px; }
    .hero p { margin: 0; color: var(--muted); font-size: 14px; }
    .pkg-card { background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 22px 24px; margin-bottom: 16px; box-shadow: 0 2px 12px rgba(15,23,42,.04); }
    .pkg-rec { border-color: #93c5fd; box-shadow: 0 4px 18px rgba(37,99,235,.08); }
    .pkg-head h2 { margin: 0 0 4px; font-size: 18px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .badge { font-size: 12px; font-weight: 600; padding: 2px 8px; border-radius: 999px; background: #f1f5f9; color: #334155; }
    .badge-rec { background: #dbeafe; color: #1d4ed8; }
    .meta { color: var(--muted); font-size: 13px; margin-bottom: 14px; }
    .actions { margin-bottom: 12px; }
    .btn { display: inline-block; text-decoration: none; padding: 10px 18px; border-radius: 10px; font-weight: 600; font-size: 14px; }
    .btn-primary { background: #111827; color: #fff; }
    .btn-primary:hover { background: #1f2937; }
    .btn-secondary { background: #f1f5f9; color: #0f172a; border: 1px solid #cbd5e1; }
    .btn-secondary:hover { background: #e2e8f0; }
    .hash-row { font-size: 13px; margin-bottom: 8px; color: #334155; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 6px; font-size: 12.5px; word-break: break-all; }
    pre { background: #0f172a; color: #e2e8f0; padding: 12px 14px; border-radius: 8px; overflow-x: auto; font-size: 12.5px; margin: 8px 0 0; }
    .guide { background: #fffbeb; border: 1px solid #fde68a; border-radius: 14px; padding: 18px 22px; margin-top: 24px; }
    .guide h3 { margin: 0 0 8px; font-size: 16px; color: #92400e; }
    .guide ol { margin: 6px 0 10px; padding-left: 20px; font-size: 14px; color: #78350f; }
    .footer { margin-top: 22px; font-size: 13px; color: var(--muted); display: flex; gap: 16px; flex-wrap: wrap; }
    .footer a { color: var(--accent); text-decoration: none; }
  </style>
</head>
<body>
  <div class="hero">
    <h1>🐾 PetPilot（灵爪助手）v${escapeHtml(input.version)}</h1>
    <p>macOS Apple Silicon (arm64) · 更新日期：${escapeHtml(releaseDate)} · 支持 HTTP Range 断点续传</p>
  </div>

  ${cardsHtml}

  <div class="guide">
    <h3>🛡 macOS 首次打开提示「无法验证开发者 / 已损坏」怎么办？</h3>
    <ol>
      <li>双击打开 <code>.dmg</code> 后，将 <strong>PetPilot.app</strong> 拖入 <strong>Applications（应用程序）</strong> 文件夹。</li>
      <li>在「访达 → 应用程序」中<strong>按住 Control 键点击（或右键）PetPilot → 打开</strong>，弹窗中点击「仍要打开」即可。</li>
      <li>若系统仍拦截，可在终端运行下方一键解除隔离属性命令后再打开：</li>
    </ol>
    <pre>xattr -cr /Applications/PetPilot.app &amp;&amp; open /Applications/PetPilot.app</pre>
  </div>

  <div class="footer">
    <a href="./SHA256SUMS.txt">📄 SHA256SUMS.txt 校验清单</a>
    <a href="./latest-mac.yml">🔄 latest-mac.yml 自动更新清单</a>
    <a href="./release.json">📡 release.json 更新源</a>
  </div>
</body>
</html>
`;
}
