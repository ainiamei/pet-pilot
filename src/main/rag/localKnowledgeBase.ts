import { app } from 'electron';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import * as zlib from 'zlib';
import {
  AIModelConfig,
  KnowledgeBaseStatus,
  KnowledgeChunkHit,
  KnowledgeSource
} from '../../shared/types';

const execFileAsync = promisify(execFile);

interface StoredChunk {
  id: string;
  sourceId: string;
  sourcePath: string;
  fileName: string;
  heading: string;
  text: string;
  tokens: string[];
  vector?: number[];
}

interface PersistedRagIndex {
  sources: KnowledgeSource[];
  chunks: StoredChunk[];
}

const TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.rst',
  '.csv',
  '.tsv',
  '.json',
  '.yaml',
  '.yml',
  '.html',
  '.htm',
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.swift',
  '.go',
  '.java',
  '.sql',
  '.sh',
  '.ps1',
  '.xml'
]);

const RICH_DOC_EXTS = new Set(['.docx', '.doc', '.rtf', '.pdf']);

// Tokenize English words + CJK unigrams & bigrams for high-recall local BM25 retrieval!
function tokenizeForBM25(input: string): string[] {
  const lower = input.toLowerCase();
  const tokens: string[] = [];

  const wordMatches = lower.match(/[a-z0-9_]{2,}/g);
  if (wordMatches) tokens.push(...wordMatches);

  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]);
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }
  return tokens;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 1e-8 ? dot / denom : 0;
}

// Pure-Node DOCX ZIP XML extractor (works on Windows/Linux/macOS with zero external packages!)
function extractDocxXmlFallback(filePath: string): string {
  try {
    const buf = fs.readFileSync(filePath);
    let offset = 0;
    while (offset + 30 < buf.length) {
      const sig = buf.readUInt32LE(offset);
      if (sig !== 0x04034b50) break;
      const method = buf.readUInt16LE(offset + 8);
      const compSize = buf.readUInt32LE(offset + 18);
      const nameLen = buf.readUInt16LE(offset + 26);
      const extraLen = buf.readUInt16LE(offset + 28);
      const entryName = buf.subarray(offset + 30, offset + 30 + nameLen).toString('utf-8');
      const dataStart = offset + 30 + nameLen + extraLen;
      const compData = buf.subarray(dataStart, dataStart + compSize);

      if (entryName === 'word/document.xml' && compSize > 0) {
        const rawXml =
          method === 8
            ? zlib.inflateRawSync(compData).toString('utf-8')
            : method === 0
              ? compData.toString('utf-8')
              : '';
        return rawXml
          .replace(/<\/w:p>/g, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .trim();
      }
      offset = dataStart + compSize;
    }
  } catch {}
  return '';
}

// Pure-Node lightweight PDF stream text extractor fallback
function extractPdfTextFallback(filePath: string): string {
  try {
    const buf = fs.readFileSync(filePath);
    const latin = buf.toString('latin1');
    const pieces: string[] = [];

    const streamRegex = /stream[\r\n]+([\s\S]*?)[\r\n]+endstream/g;
    let match: RegExpExecArray | null;
    while ((match = streamRegex.exec(latin)) !== null && pieces.length < 600) {
      const rawBytes = Buffer.from(match[1], 'latin1');
      let decoded = '';
      try {
        decoded = zlib.inflateSync(rawBytes).toString('utf-8');
      } catch {
        decoded = match[1];
      }
      const strLiterals = decoded.match(/\(([^()\\]|\\.)+\)/g);
      if (strLiterals) {
        for (const lit of strLiterals) {
          const inner = lit.slice(1, -1).replace(/\\([()\\])/g, '$1');
          if (/[\u4e00-\u9fffa-zA-Z0-9]{2,}/.test(inner)) {
            pieces.push(inner);
          }
        }
      }
    }
    return pieces.join(' ').trim();
  } catch {
    return '';
  }
}

export class LocalKnowledgeBase {
  private indexPath: string;
  private sources: KnowledgeSource[] = [];
  private chunks: StoredChunk[] = [];
  private indexing = false;
  private progressText = '';
  private onStatusChange?: (st: KnowledgeBaseStatus) => void;
  private watchers = new Map<string, fs.FSWatcher>();
  private pendingFileTimers = new Map<string, NodeJS.Timeout>();
  private lastAiConfig?: AIModelConfig;

  constructor(onStatusChange?: (st: KnowledgeBaseStatus) => void) {
    this.onStatusChange = onStatusChange;
    const dataDir = path.join(app.getPath('userData'), 'petpilot-data');
    fs.mkdirSync(dataDir, { recursive: true });
    this.indexPath = path.join(dataDir, 'rag-index.json');
    this.load();
    for (const src of this.sources) this.attachWatcher(src);
  }

  setAiConfig(cfg: AIModelConfig): void {
    this.lastAiConfig = cfg;
  }

  // Debounced fs.watch: re-index ONLY the single changed document within ~1s of saving!
  private attachWatcher(src: KnowledgeSource): void {
    if (this.watchers.has(src.id) || !fs.existsSync(src.path)) return;
    try {
      const isDir = src.kind === 'folder';
      const watcher = fs.watch(
        src.path,
        { recursive: isDir, persistent: false },
        (_evt, fileName) => {
          const changedPath = isDir
            ? fileName
              ? path.join(src.path, fileName.toString())
              : ''
            : src.path;
          if (!changedPath) return;
          const ext = path.extname(changedPath).toLowerCase();
          if (!TEXT_EXTS.has(ext) && !RICH_DOC_EXTS.has(ext)) return;
          if (/[\\/](node_modules|\.git)[\\/]/.test(changedPath)) return;
          if (path.basename(changedPath).startsWith('.') || path.basename(changedPath).startsWith('~$')) return;

          const prev = this.pendingFileTimers.get(changedPath);
          if (prev) clearTimeout(prev);
          this.pendingFileTimers.set(
            changedPath,
            setTimeout(() => {
              this.pendingFileTimers.delete(changedPath);
              this.reindexSingleFile(src.id, changedPath).catch(() => {});
            }, 900)
          );
        }
      );
      this.watchers.set(src.id, watcher);
    } catch {}
  }

  private detachWatcher(sourceId: string): void {
    const w = this.watchers.get(sourceId);
    if (w) {
      try {
        w.close();
      } catch {}
      this.watchers.delete(sourceId);
    }
  }

  async reindexSingleFile(sourceId: string, filePath: string): Promise<void> {
    const src = this.sources.find((s) => s.id === sourceId);
    if (!src) return;

    const hadBefore = this.chunks.some((c) => c.sourcePath === filePath);
    this.chunks = this.chunks.filter((c) => c.sourcePath !== filePath);

    let added: StoredChunk[] = [];
    if (fs.existsSync(filePath)) {
      const text = await this.extractDocumentText(filePath);
      if (text.trim()) {
        added = this.splitIntoChunks(`${sourceId}_${Date.now().toString(36)}`, filePath, text).map(
          (c) => ({ ...c, sourceId })
        );
        if (src.hasVectors && this.lastAiConfig && added.length > 0) {
          const slice = added.slice(0, 20);
          const vecs = await this.fetchEmbeddingsBatch(
            slice.map((c) => `${c.heading}\n${c.text}`),
            this.lastAiConfig
          );
          if (vecs) slice.forEach((c, i) => vecs[i] && (c.vector = vecs[i]));
        }
        this.chunks.push(...added);
      }
    }

    const srcChunks = this.chunks.filter((c) => c.sourceId === sourceId);
    src.chunkCount = srcChunks.length;
    src.docCount = new Set(srcChunks.map((c) => c.sourcePath)).size;
    src.indexedAt = Date.now();

    if (hadBefore || added.length > 0) {
      this.progressText = `⚡ 已增量同步：${path.basename(filePath)}`;
      this.save();
      this.notify();
      setTimeout(() => {
        if (!this.indexing) {
          this.progressText = '';
          this.notify();
        }
      }, 2500);
    }
  }

  destroy(): void {
    for (const id of Array.from(this.watchers.keys())) this.detachWatcher(id);
  }

  private load(): void {
    if (!fs.existsSync(this.indexPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8')) as PersistedRagIndex;
      this.sources = Array.isArray(parsed.sources) ? parsed.sources : [];
      this.chunks = Array.isArray(parsed.chunks) ? parsed.chunks : [];
    } catch {
      this.sources = [];
      this.chunks = [];
    }
  }

  private save(): void {
    const payload: PersistedRagIndex = {
      sources: this.sources,
      chunks: this.chunks
    };
    fs.writeFileSync(this.indexPath, JSON.stringify(payload), 'utf-8');
  }

  getStatus(): KnowledgeBaseStatus {
    const totalDocs = this.sources.reduce((a, s) => a + s.docCount, 0);
    const vectorCount = this.chunks.filter((c) => c.vector && c.vector.length > 0).length;
    return {
      sources: this.sources,
      totalDocs,
      totalChunks: this.chunks.length,
      vectorCount,
      indexing: this.indexing,
      progressText: this.progressText
    };
  }

  private notify(): void {
    this.onStatusChange?.(this.getStatus());
  }

  private async extractDocumentText(filePath: string): Promise<string> {
    const ext = path.extname(filePath).toLowerCase();
    try {
      if (TEXT_EXTS.has(ext)) {
        const raw = fs.readFileSync(filePath, 'utf-8');
        if (ext === '.html' || ext === '.htm') {
          return raw
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        }
        return raw.slice(0, 120_000);
      }

      if (ext === '.docx' || ext === '.doc' || ext === '.rtf') {
        if (process.platform === 'darwin') {
          try {
            const { stdout } = await execFileAsync(
              '/usr/bin/textutil',
              ['-convert', 'txt', '-stdout', filePath],
              { timeout: 6000, maxBuffer: 8 * 1024 * 1024 }
            );
            if (stdout.trim()) return stdout.slice(0, 120_000);
          } catch {}
        }
        if (ext === '.docx') {
          return extractDocxXmlFallback(filePath).slice(0, 120_000);
        }
      }

      if (ext === '.pdf') {
        if (process.platform === 'darwin') {
          try {
            // Try Swift PDFKit inline one-liner via python3/mdls or fallback
            const { stdout } = await execFileAsync(
              '/usr/bin/mdls',
              ['-raw', '-name', 'kMDItemTextContent', filePath],
              { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }
            );
            if (stdout && stdout !== '(null)' && stdout.trim().length > 20) {
              return stdout.slice(0, 120_000);
            }
          } catch {}
        }
        return extractPdfTextFallback(filePath).slice(0, 120_000);
      }
    } catch {}
    return '';
  }

  private collectCandidateFiles(targetPath: string, maxFiles = 180): string[] {
    if (!fs.existsSync(targetPath)) return [];
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) return [targetPath];

    const results: string[] = [];
    const skipDirs = new Set([
      'node_modules',
      '.git',
      'dist',
      'build',
      'out',
      '.next',
      'Library',
      '__pycache__'
    ]);

    const walk = (dir: string, depth: number) => {
      if (depth > 5 || results.length >= maxFiles) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (results.length >= maxFiles) break;
        if (ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (!skipDirs.has(ent.name)) walk(full, depth + 1);
        } else if (ent.isFile()) {
          const ext = path.extname(ent.name).toLowerCase();
          if (TEXT_EXTS.has(ext) || RICH_DOC_EXTS.has(ext)) {
            try {
              const sz = fs.statSync(full).size;
              if (sz > 0 && sz <= 15 * 1024 * 1024) {
                results.push(full);
              }
            } catch {}
          }
        }
      }
    };

    walk(targetPath, 0);
    return results;
  }

  private splitIntoChunks(
    sourceId: string,
    filePath: string,
    rawText: string
  ): StoredChunk[] {
    const clean = rawText.replace(/\r\n/g, '\n').trim();
    if (!clean) return [];

    const fileName = path.basename(filePath);
    const lines = clean.split('\n');
    const chunks: StoredChunk[] = [];

    let currentHeading = fileName;
    let buffer = '';
    const maxChunkChars = 640;

    const flush = () => {
      const trimmed = buffer.trim();
      if (trimmed.length < 12) return;
      const tokens = tokenizeForBM25(`${fileName} ${currentHeading} ${trimmed}`);
      chunks.push({
        id: `chk_${sourceId}_${chunks.length}`,
        sourceId,
        sourcePath: filePath,
        fileName,
        heading: currentHeading,
        text: trimmed,
        tokens: tokens.slice(0, 450)
      });
    };

    for (const line of lines) {
      const headingMatch = line.match(/^#{1,4}\s+(.+)/);
      if (headingMatch) {
        if (buffer.length >= 180) {
          flush();
          buffer = '';
        }
        currentHeading = headingMatch[1].trim().slice(0, 80);
      }

      if (buffer.length + line.length + 1 > maxChunkChars) {
        flush();
        // Keep 90-char semantic overlap
        buffer = buffer.slice(-90) + '\n' + line;
      } else {
        buffer += (buffer ? '\n' : '') + line;
      }
      if (chunks.length >= 80) break;
    }
    flush();

    return chunks;
  }

  private async fetchEmbeddingsBatch(
    texts: string[],
    aiConfig?: AIModelConfig
  ): Promise<number[][] | null> {
    if (!aiConfig || texts.length === 0) return null;
    try {
      if (aiConfig.provider === 'ollama') {
        const base = (aiConfig.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
        const model = aiConfig.embeddingModel || 'nomic-embed-text';
        const vectors: number[][] = [];
        for (const t of texts) {
          const r = await fetch(`${base}/api/embeddings`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, prompt: t.slice(0, 1500) })
          });
          if (!r.ok) return null;
          const data = (await r.json()) as any;
          if (!Array.isArray(data.embedding)) return null;
          vectors.push(data.embedding.slice(0, 512).map((n: number) => Number(n.toFixed(4))));
        }
        return vectors;
      }

      if (!aiConfig.apiKey?.trim()) return null;
      const base = (aiConfig.baseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(
        /\/+$/,
        ''
      );
      const model = aiConfig.embeddingModel || 'text-embedding-v3';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aiConfig.apiKey}`
      };
      if (aiConfig.workspaceId) {
        headers['X-DashScope-WorkSpace'] = aiConfig.workspaceId;
      }

      const resp = await fetch(`${base}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          input: texts.map((t) => t.slice(0, 1500))
        })
      });
      if (!resp.ok) return null;
      const json = (await resp.json()) as any;
      if (!Array.isArray(json.data)) return null;
      return json.data.map((d: any) =>
        (d.embedding || []).slice(0, 512).map((n: number) => Number(n.toFixed(4)))
      );
    } catch {
      return null;
    }
  }

  async addAndIndexSource(targetPath: string, aiConfig?: AIModelConfig): Promise<KnowledgeBaseStatus> {
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      return this.getStatus();
    }

    this.indexing = true;
    this.progressText = `正在扫描 ${path.basename(resolved)}…`;
    this.notify();

    try {
      // Remove previous index for same path if re-indexing
      const existing = this.sources.find((s) => s.path === resolved);
      const sourceId = existing?.id || `rag_${Date.now().toString(36)}`;
      this.sources = this.sources.filter((s) => s.id !== sourceId);
      this.chunks = this.chunks.filter((c) => c.sourceId !== sourceId);

      const files = this.collectCandidateFiles(resolved);
      const newChunks: StoredChunk[] = [];
      let docCount = 0;

      for (let i = 0; i < files.length; i++) {
        const fp = files[i];
        this.progressText = `正在解析 (${i + 1}/${files.length}): ${path.basename(fp)}`;
        this.notify();
        const text = await this.extractDocumentText(fp);
        if (!text.trim()) continue;
        docCount += 1;
        const fileChunks = this.splitIntoChunks(sourceId, fp, text);
        newChunks.push(...fileChunks);
        if (this.chunks.length + newChunks.length >= 3500) break;
      }

      // Compute dense vector embeddings for up to 96 chunks per source so indexing stays snappy!
      let hasVectors = false;
      if (newChunks.length > 0 && aiConfig) {
        this.progressText = `正在生成语义向量索引 (${Math.min(newChunks.length, 96)} 个片段)…`;
        this.notify();
        const batchSize = 10;
        const limit = Math.min(newChunks.length, 96);
        for (let offset = 0; offset < limit; offset += batchSize) {
          const slice = newChunks.slice(offset, offset + batchSize);
          const vecs = await this.fetchEmbeddingsBatch(
            slice.map((c) => `${c.heading}\n${c.text}`),
            aiConfig
          );
          if (!vecs) break;
          hasVectors = true;
          slice.forEach((c, idx) => {
            if (vecs[idx]) c.vector = vecs[idx];
          });
        }
      }

      const stat = fs.statSync(resolved);
      const srcRecord: KnowledgeSource = {
        id: sourceId,
        path: resolved,
        name: path.basename(resolved),
        kind: stat.isDirectory() ? 'folder' : 'file',
        docCount,
        chunkCount: newChunks.length,
        indexedAt: Date.now(),
        hasVectors
      };

      this.sources.unshift(srcRecord);
      this.chunks.push(...newChunks);
      this.save();
      if (aiConfig) this.lastAiConfig = aiConfig;
      this.detachWatcher(sourceId);
      this.attachWatcher(srcRecord);
    } finally {
      this.indexing = false;
      this.progressText = '';
      this.notify();
    }

    return this.getStatus();
  }

  removeSource(sourceId: string): KnowledgeBaseStatus {
    this.detachWatcher(sourceId);
    this.sources = this.sources.filter((s) => s.id !== sourceId);
    this.chunks = this.chunks.filter((c) => c.sourceId !== sourceId);
    this.save();
    this.notify();
    return this.getStatus();
  }

  // Hybrid BM25 + Dense Vector Cosine Search with Source Citations!
  async search(
    query: string,
    topK = 5,
    aiConfig?: AIModelConfig
  ): Promise<KnowledgeChunkHit[]> {
    if (!query.trim() || this.chunks.length === 0) return [];

    const qTokens = Array.from(new Set(tokenizeForBM25(query)));
    const N = this.chunks.length;
    const avgDl =
      this.chunks.reduce((acc, c) => acc + (c.tokens.length || 1), 0) / Math.max(1, N);

    // Document frequency per query token
    const df = new Map<string, number>();
    for (const qt of qTokens) df.set(qt, 0);
    for (const c of this.chunks) {
      const seen = new Set(c.tokens);
      for (const qt of qTokens) {
        if (seen.has(qt)) df.set(qt, (df.get(qt) || 0) + 1);
      }
    }

    // Standard Okapi BM25 parameters
    const k1 = 1.5;
    const b = 0.75;
    const bm25Raw = new Float64Array(N);
    let maxBm25 = 0;

    for (let i = 0; i < N; i++) {
      const c = this.chunks[i];
      const dl = c.tokens.length || 1;
      const tfMap = new Map<string, number>();
      for (const t of c.tokens) {
        if (df.has(t)) tfMap.set(t, (tfMap.get(t) || 0) + 1);
      }
      let score = 0;
      for (const [qt, tf] of tfMap.entries()) {
        const docFreq = df.get(qt) || 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        score += (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * (dl / avgDl)));
      }
      bm25Raw[i] = score;
      if (score > maxBm25) maxBm25 = score;
    }

    // Optional Query Vector if indexed chunks contain vectors
    let queryVec: number[] | null = null;
    const anyVector = this.chunks.some((c) => c.vector && c.vector.length > 0);
    if (anyVector && aiConfig) {
      const vecBatch = await this.fetchEmbeddingsBatch([query], aiConfig);
      if (vecBatch && vecBatch[0]) queryVec = vecBatch[0];
    }

    const scored: KnowledgeChunkHit[] = [];
    for (let i = 0; i < N; i++) {
      const c = this.chunks[i];
      const normBm25 = maxBm25 > 0 ? bm25Raw[i] / maxBm25 : 0;
      const vecSim =
        queryVec && c.vector && c.vector.length === queryVec.length
          ? Math.max(0, cosineSimilarity(queryVec, c.vector))
          : 0;

      const usedHybrid = Boolean(queryVec && c.vector);
      const finalScore = usedHybrid ? vecSim * 0.55 + normBm25 * 0.45 : normBm25;

      if (finalScore > 0.05) {
        scored.push({
          chunkId: c.id,
          sourcePath: c.sourcePath,
          fileName: c.fileName,
          heading: c.heading,
          snippet: c.text,
          score: Number(finalScore.toFixed(3)),
          matchMode: usedHybrid ? 'hybrid_vector_bm25' : 'bm25_fts'
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, Math.max(1, Math.min(12, topK)));
  }
}
