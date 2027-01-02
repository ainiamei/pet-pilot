import * as crypto from 'node:crypto';
import * as http from 'node:http';
import * as os from 'node:os';
import QRCode from 'qrcode';

export interface MobileBridgeSessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  messageCount: number;
  lastReply?: string;
}

export interface MobileBridgeStatus {
  running: boolean;
  port?: number;
  localUrl?: string;
  pairUrl?: string;
  qrSvg?: string;
  connectedClients: number;
  startedAt?: number;
}

export interface MobileBridgeDeps {
  isBusy: () => boolean;
  listSessions: () => MobileBridgeSessionSummary[];
  getSessionMessages: (sessionId: string) => Array<{ role: string; content: string; createdAt?: number }> | null;
  onDispatch: (input: { prompt: string; sessionId?: string }) => Promise<{ ok: boolean; sessionId?: string; message?: string; error?: string }>;
  onStop: () => boolean | Promise<boolean>;
}

export function pickBestLanIpv4(): string {
  const ifaces = os.networkInterfaces();
  const candidates: Array<{ address: string; priority: number }> = [];
  for (const [name, entries] of Object.entries(ifaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      let priority = 1;
      if (/^192\.168\./.test(entry.address)) priority = 3;
      else if (/^10\./.test(entry.address)) priority = 2;
      if (/^(en0|eth0|wlan0|wi-fi)/i.test(name)) priority += 2;
      candidates.push({ address: entry.address, priority });
    }
  }
  candidates.sort((a, b) => b.priority - a.priority);
  return candidates[0]?.address || '127.0.0.1';
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<any> {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf-8').trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('无效 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function renderMobileLockedHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>Intovo 手机遥控台 · 需要扫码鉴权</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background:#0f172a; color:#f8fafc; margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; padding:24px; text-align:center; }
    .card { max-width:360px; background:#1e293b; border:1px solid #334155; border-radius:16px; padding:24px; }
    h1 { font-size:20px; margin:0 0 10px; }
    p { font-size:14px; color:#cbd5e1; line-height:1.6; margin:0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>🔒 需要重新扫码授权</h1>
    <p>请在电脑端打开 <strong>Intovo → 设置 → 远程与日程 → 手机扫码轻遥控台</strong>，使用微信或手机浏览器扫描最新二维码即可接入。</p>
  </div>
</body>
</html>`;
}

function renderMobileConsoleHtml(hostname: string): string {
  const safeHost = hostname.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>Intovo 手机轻遥控台</title>
  <style>
    :root { color-scheme: dark; --bg:#0b1120; --card:#111827; --border:#1f2937; --accent:#2563eb; --text:#f8fafc; --muted:#94a3b8; }
    * { box-sizing: border-box; }
    body { margin:0; background:var(--bg); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; padding:14px 14px 96px; }
    .head { display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; }
    .head h1 { font-size:18px; margin:0; }
    .badge { font-size:12px; padding:3px 10px; border-radius:999px; background:#1e293b; color:#93c5fd; }
    .badge.busy { background:#7c2d12; color:#fdba74; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:14px; padding:14px; margin-bottom:12px; }
    .pills { display:flex; gap:8px; flex-wrap:wrap; margin-bottom:10px; }
    .pill { background:#1e293b; color:#e2e8f0; border:1px solid #334155; border-radius:999px; padding:6px 12px; font-size:12.5px; }
    textarea { width:100%; min-height:78px; border-radius:10px; border:1px solid #334155; background:#0f172a; color:#fff; padding:10px; font-size:15px; resize:vertical; }
    .row { display:flex; gap:8px; margin-top:10px; }
    button.primary { flex:1; background:var(--accent); color:#fff; border:none; border-radius:10px; padding:11px; font-size:15px; font-weight:600; }
    button.ghost { background:#1e293b; color:#e2e8f0; border:1px solid #334155; border-radius:10px; padding:11px 14px; font-size:14px; }
    .sess { border-top:1px solid var(--border); padding:10px 0; }
    .sess:first-child { border-top:none; padding-top:0; }
    .sess-title { font-size:14px; font-weight:600; margin-bottom:4px; }
    .sess-reply { font-size:13px; color:var(--muted); white-space:pre-wrap; word-break:break-word; max-height:140px; overflow:auto; }
    .toast { font-size:13px; color:#86efac; margin-top:8px; min-height:18px; }
  </style>
</head>
<body>
  <div class="head">
    <h1>📱 Intovo 遥控 · ${safeHost}</h1>
    <span id="stateBadge" class="badge">连接中…</span>
  </div>
  <div class="card">
    <div class="pills">
      <button class="pill" onclick="quickSend('生成今日工作与文件简报')">📊 今日简报</button>
      <button class="pill" onclick="quickSend('检查当前工作区最新文件并总结核心进展')">📂 工作区进展</button>
      <button class="pill" onclick="stopTask()">⏹ 停止当前任务</button>
    </div>
    <textarea id="prompt" placeholder="输入或语音口述任务，让电脑自动执行（如：整理桌面最新 PDF 并输出汇总表）…"></textarea>
    <div class="row">
      <button class="ghost" id="voiceBtn" onclick="toggleVoice()">🎙️ 语音</button>
      <button class="primary" onclick="sendTask()">🚀 发送给电脑执行</button>
    </div>
    <div id="toast" class="toast"></div>
  </div>
  <div class="card">
    <div style="font-size:13px;color:var(--muted);margin-bottom:8px;">最近任务与产出（自动刷新）</div>
    <div id="sessions">加载中…</div>
  </div>
  <script>
    let activeSessionId = '';
    const toast = (m) => { document.getElementById('toast').textContent = m || ''; };
    async function refresh() {
      try {
        const res = await fetch('/api/status');
        if (!res.ok) return;
        const data = await res.json();
        const badge = document.getElementById('stateBadge');
        badge.textContent = data.busy ? '⚡ 电脑执行中' : '✅ 空闲就绪';
        badge.className = 'badge' + (data.busy ? ' busy' : '');
        const box = document.getElementById('sessions');
        if (!data.sessions || !data.sessions.length) {
          box.innerHTML = '<div class="sess-reply">暂无会话，发一条指令即可开始。</div>';
          return;
        }
        box.innerHTML = data.sessions.map(s =>
          '<div class="sess" onclick="selectSession(\\'' + s.id + '\\')">' +
          '<div class="sess-title">' + esc(s.title || '未命名会话') + '</div>' +
          '<div class="sess-reply">' + esc(s.lastReply || '等待回复…') + '</div></div>'
        ).join('');
      } catch {}
    }
    function esc(s) { return String(s || '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
    function selectSession(id) { activeSessionId = id; toast('已切换至会话 ' + id.slice(0, 8)); }
    async function quickSend(text) { document.getElementById('prompt').value = text; await sendTask(); }
    async function sendTask() {
      const el = document.getElementById('prompt');
      const prompt = el.value.trim();
      if (!prompt) return;
      toast('正在派发任务至电脑…');
      const res = await fetch('/api/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, sessionId: activeSessionId || undefined })
      });
      const data = await res.json();
      if (data.ok) {
        if (data.sessionId) activeSessionId = data.sessionId;
        el.value = '';
        toast('✅ 已派发到电脑执行，结果将自动回显');
        setTimeout(refresh, 800);
      } else {
        toast('❌ ' + (data.error || '派发失败'));
      }
    }
    async function stopTask() {
      await fetch('/api/stop', { method: 'POST' });
      toast('⏹ 已发送停止信号');
      setTimeout(refresh, 500);
    }
    function toggleVoice() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { toast('当前浏览器不支持原生语音识别，请直接输入或使用手机输入法语音转文字'); return; }
      const rec = new SR();
      rec.lang = 'zh-CN';
      rec.onresult = (e) => {
        const txt = e.results?.[0]?.[0]?.transcript || '';
        if (txt) document.getElementById('prompt').value += txt;
      };
      rec.start();
      toast('🎙️ 请开始说话…');
    }
    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
}

/**
 * Lightweight zero-install Mobile QR Remote Bridge server:
 * Generates an offline SVG QR code with a 256-bit pairing token; scanning with WeChat or
 * phone browser binds an HttpOnly SameSite=Strict session cookie for instant remote task dispatch.
 */
export class MobileRemoteBridgeServer {
  private server: http.Server | null = null;
  private pairToken = '';
  private validSessions = new Set<string>();
  private port = 0;
  private publicBaseUrl = '';
  private startedAt = 0;
  private cachedQrSvg = '';
  private cachedPairUrl = '';
  private cachedLocalUrl = '';

  constructor(private readonly deps: MobileBridgeDeps) {}

  private isAuthenticated(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (auth && auth.startsWith('Bearer ') && this.pairToken) {
      const bearer = auth.slice(7).trim();
      if (timingSafeEqualStr(bearer, this.pairToken)) return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies['intovo_mobile_sid'];
    if (sid && this.validSessions.has(sid)) return true;
    return false;
  }

  private async rebuildQrMetadata(): Promise<void> {
    const lanIp = pickBestLanIpv4();
    this.cachedLocalUrl = `http://${lanIp}:${this.port}`;
    const base = (this.publicBaseUrl || this.cachedLocalUrl).replace(/\/+$/, '');
    this.cachedPairUrl = `${base}/?token=${encodeURIComponent(this.pairToken)}`;
    this.cachedQrSvg = await QRCode.toString(this.cachedPairUrl, {
      type: 'svg',
      margin: 1,
      width: 184,
      color: { dark: '#0f172a', light: '#ffffff' }
    });
  }

  async start(opts?: { port?: number; host?: string; publicBaseUrl?: string }): Promise<MobileBridgeStatus> {
    if (this.server) {
      if (opts?.publicBaseUrl !== undefined) {
        this.publicBaseUrl = opts.publicBaseUrl.trim();
        await this.rebuildQrMetadata();
      }
      return this.getStatus();
    }

    this.publicBaseUrl = String(opts?.publicBaseUrl || '').trim();
    this.pairToken = crypto.randomBytes(24).toString('base64url');
    this.validSessions.clear();

    const srv = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://localhost');

        // 1. Pairing handshake via QR code URL `/?token=<token>`
        if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
          const candidate = url.searchParams.get('token') || '';
          if (this.pairToken && timingSafeEqualStr(candidate, this.pairToken)) {
            const sid = crypto.randomBytes(24).toString('base64url');
            this.validSessions.add(sid);
            res.writeHead(302, {
              Location: '/',
              'Set-Cookie': `intovo_mobile_sid=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Strict`
            });
            res.end();
            return;
          }
          res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(renderMobileLockedHtml());
          return;
        }

        // 2. Mobile H5 page
        if (req.method === 'GET' && url.pathname === '/') {
          if (!this.isAuthenticated(req)) {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderMobileLockedHtml());
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(renderMobileConsoleHtml(os.hostname()));
          return;
        }

        // 3. Authenticated JSON API
        if (url.pathname.startsWith('/api/')) {
          if (!this.isAuthenticated(req)) {
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: '未授权，请重新扫描电脑端二维码。' }));
            return;
          }

          if (req.method === 'GET' && url.pathname === '/api/status') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(
              JSON.stringify({
                ok: true,
                hostname: os.hostname(),
                busy: this.deps.isBusy(),
                sessions: this.deps.listSessions().slice(0, 8)
              })
            );
            return;
          }

          if (req.method === 'POST' && url.pathname === '/api/dispatch') {
            const body = await readJsonBody(req);
            const prompt = String(body?.prompt || '').trim();
            if (!prompt || prompt.length > 6000) {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '请输入 1–6000 字的任务指令。' }));
              return;
            }
            const out = await this.deps.onDispatch({
              prompt,
              sessionId: typeof body?.sessionId === 'string' ? body.sessionId : undefined
            });
            res.writeHead(out.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(out));
            return;
          }

          if (req.method === 'POST' && url.pathname === '/api/stop') {
            const stopped = await this.deps.onStop();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, stopped }));
            return;
          }

          if (req.method === 'GET' && url.pathname.startsWith('/api/session/')) {
            const sessionId = decodeURIComponent(url.pathname.slice('/api/session/'.length));
            const messages = this.deps.getSessionMessages(sessionId);
            if (!messages) {
              res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: '未找到会话' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: true, sessionId, messages: messages.slice(-12) }));
            return;
          }
        }

        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
      } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || '服务器内部错误' }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(opts?.port ?? 0, opts?.host ?? '0.0.0.0', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });

    const addr = srv.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    this.server = srv;
    this.startedAt = Date.now();
    await this.rebuildQrMetadata();
    return this.getStatus();
  }

  async rotateToken(): Promise<MobileBridgeStatus> {
    if (!this.server) return this.getStatus();
    this.pairToken = crypto.randomBytes(24).toString('base64url');
    this.validSessions.clear();
    await this.rebuildQrMetadata();
    return this.getStatus();
  }

  async stop(): Promise<MobileBridgeStatus> {
    this.validSessions.clear();
    this.pairToken = '';
    const srv = this.server;
    this.server = null;
    this.port = 0;
    this.cachedQrSvg = '';
    this.cachedPairUrl = '';
    this.cachedLocalUrl = '';
    this.startedAt = 0;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    return this.getStatus();
  }

  getStatus(): MobileBridgeStatus {
    return {
      running: Boolean(this.server),
      port: this.port || undefined,
      localUrl: this.cachedLocalUrl || undefined,
      pairUrl: this.cachedPairUrl || undefined,
      qrSvg: this.cachedQrSvg || undefined,
      connectedClients: this.validSessions.size,
      startedAt: this.startedAt || undefined
    };
  }
}
