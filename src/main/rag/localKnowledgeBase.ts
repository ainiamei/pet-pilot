import { app } from 'electron';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as zlib from 'zlib';
import JSZip from 'jszip';
import { createHash, randomUUID } from 'node:crypto';
import { allowBundledFallback, bundledEmbeddingReady, embedLocally, localEmbeddingVersion, useBundledText } from '../models/offlineModels';
import { providerUnavailable } from '../agent/modelAvailability';
import { compatibleModelEndpoint, modelBaseUrl, modelFetch } from '../agent/modelTransport';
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
  vectorModel?: string;
}

interface PersistedRagIndex {
  sources: KnowledgeSource[];
  chunks: StoredChunk[];
  fileVersions?: Record<string, Record<string, string>>;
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

const RICH_DOC_EXTS = new Set(['.docx', '.doc', '.rtf', '.pdf', '.xlsx', '.pptx']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'Library', '__pycache__']);
const MAX_SOURCE_FILES = 180;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_CHUNKS = 3500;

function fileVersion(filePath: string): string | undefined {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  const ext = path.extname(filePath).toLowerCase();
  if (!stat?.isFile() || stat.size === 0 || stat.size > MAX_FILE_BYTES || !(TEXT_EXTS.has(ext) || RICH_DOC_EXTS.has(ext))) return;
  return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
}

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
async function extractOfficeArchiveText(filePath: string, ext: '.xlsx' | '.pptx'): Promise<string> {
  try {
    const zip = await JSZip.loadAsync(await fs.promises.readFile(filePath));
    const decodeXml = (xml: string) =>
      xml
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");

    if (ext === '.pptx') {
      const slideNames = Object.keys(zip.files)
        .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
        .sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0));
      const slides: string[] = [];
      for (let i = 0; i < slideNames.length; i++) {
        const xml = await zip.files[slideNames[i]].async('string');
        const runs = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)]
          .map((m) => decodeXml(m[1]).trim())
          .filter(Boolean);
        if (runs.length) slides.push(`# Slide ${i + 1}\n${runs.join(' ')}`);
      }
      return slides.join('\n\n');
    }

    // .xlsx: read sharedStrings + worksheets
    const sharedStrings: string[] = [];
    const ssEntry = zip.files['xl/sharedStrings.xml'];
    if (ssEntry) {
      const ssXml = await ssEntry.async('string');
      for (const si of ssXml.matchAll(/<si[\s\S]*?<\/si>/g)) {
        const parts = [...si[0].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1]));
        sharedStrings.push(parts.join(''));
      }
    }
    const sheetNames = Object.keys(zip.files)
      .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name))
      .sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0));
    const sections: string[] = [];
    for (let i = 0; i < sheetNames.length; i++) {
      const xml = await zip.files[sheetNames[i]].async('string');
      const rows: string[] = [];
      for (const rowMatch of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells: string[] = [];
        for (const cMatch of rowMatch[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
          const attrs = cMatch[1];
          const body = cMatch[2];
          const tMatch = /\bt="([^"]+)"/.exec(attrs)?.[1];
          if (tMatch === 's') {
            const idx = Number(/<v>(\d+)<\/v>/.exec(body)?.[1]);
            if (Number.isInteger(idx) && sharedStrings[idx] !== undefined) cells.push(sharedStrings[idx]);
          } else if (tMatch === 'inlineStr') {
            const text = [...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1])).join('');
            if (text) cells.push(text);
          } else {
            const val = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
            if (val !== undefined) cells.push(decodeXml(val));
          }
        }
        if (cells.length) rows.push(cells.join('\t'));
        if (rows.length >= 400) break;
      }
      if (rows.length) sections.push(`# Sheet ${i + 1}\n${rows.join('\n')}`);
    }
    return sections.join('\n\n');
  } catch {
    return '';
  }
}

export interface PersonalPresetFolder {
  label: string;
  path: string;
  icon: string;
}

export function listPersonalPresetFolders(): PersonalPresetFolder[] {
  const home = os.homedir();
  const candidates: PersonalPresetFolder[] = [
    { label: '桌面 (Desktop)', path: path.join(home, 'Desktop'), icon: '🖥️' },
    { label: '下载 (Downloads)', path: path.join(home, 'Downloads'), icon: '📥' },
    { label: '文稿 (Documents)', path: path.join(home, 'Documents'), icon: '📁' }
  ];
  const presets = candidates.filter((item) => fs.existsSync(item.path));

  // Auto-detect Obsidian vaults on macOS/Windows!
  const obsidianCfg =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json')
      : path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'obsidian', 'obsidian.json');
  try {
    if (fs.existsSync(obsidianCfg)) {
      const parsed = JSON.parse(fs.readFileSync(obsidianCfg, 'utf-8'));
      const vaults = parsed?.vaults && typeof parsed.vaults === 'object' ? Object.values(parsed.vaults) : [];
      for (const v of vaults as any[]) {
        if (typeof v?.path === 'string' && fs.existsSync(v.path) && !presets.some((p) => p.path === v.path)) {
          presets.push({
            label: `Obsidian · ${path.basename(v.path)}`,
            path: v.path,
            icon: '🟣'
          });
        }
      }
    }
  } catch {}
  return presets;
}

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
  private versions = new Map<string, Map<string, string>>();
  private watchers = new Map<string, { handles: fs.FSWatcher[]; pending: Set<string>; timer?: NodeJS.Timeout }>();
  private indexQueue: Promise<unknown> = Promise.resolve();
  private backfill?: Promise<void>;
  private closed = false;
  private getAiConfig?: () => AIModelConfig;
  private onStatusChange?: (st: KnowledgeBaseStatus) => void;

  constructor(onStatusChange?: (st: KnowledgeBaseStatus) => void, getAiConfig?: () => AIModelConfig) {
    this.getAiConfig = getAiConfig;
    this.onStatusChange = onStatusChange;
    const dataDir = path.join(app.getPath('userData'), 'petpilot-data');
    fs.mkdirSync(dataDir, { recursive: true });
    this.indexPath = path.join(dataDir, 'rag-index.json');
    this.load();
    for (const source of this.sources) {
      this.watchSource(source, true);
    }
    if (bundledEmbeddingReady()) setImmediate(() => { void this.migrateLocalVectors(); });
  }

  private load(): void {
    if (!fs.existsSync(this.indexPath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8')) as PersistedRagIndex;
      this.sources = Array.isArray(parsed.sources) ? parsed.sources : [];
      this.chunks = Array.isArray(parsed.chunks) ? parsed.chunks : [];
      this.versions = new Map(Object.entries(parsed.fileVersions || {}).map(([id, files]) => [id, new Map(Object.entries(files))]));
    } catch {
      this.sources = [];
      this.chunks = [];
    }
  }

  private save(): void {
    const payload: PersistedRagIndex = {
      sources: this.sources,
      chunks: this.chunks,
      fileVersions: Object.fromEntries([...this.versions].map(([id, files]) => [id, Object.fromEntries(files)]))
    };
    fs.writeFileSync(this.indexPath + '.tmp', JSON.stringify(payload), 'utf-8');
    fs.renameSync(this.indexPath + '.tmp', this.indexPath);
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

  async extractDocumentText(filePath: string): Promise<string> {
    const ext = path.extname(filePath).toLowerCase();
    try {
      if (TEXT_EXTS.has(ext)) {
        const raw = await fs.promises.readFile(filePath, 'utf-8');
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

      if (ext === '.xlsx' || ext === '.pptx') {
        const extracted = await extractOfficeArchiveText(filePath, ext);
        if (extracted) return extracted.slice(0, 120_000);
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

  private collectCandidateFiles(targetPath: string): string[] {
    const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return fileVersion(targetPath) ? [targetPath] : [];
    const results: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 5) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch { return; }
      for (const entry of entries) {
        if (results.length >= MAX_SOURCE_FILES) break;
        if (entry.name.startsWith('.')) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) walk(file, depth + 1);
        if (entry.isFile() && fileVersion(file)) results.push(file);
      }
    };
    walk(targetPath, 0);
    return results;
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.indexQueue.then(run);
    this.indexQueue = next.catch(() => {});
    return next;
  }

  private closeWatcher(sourceId: string): void {
    const watcher = this.watchers.get(sourceId);
    if (!watcher) return;
    clearTimeout(watcher.timer);
    watcher.handles.forEach((handle) => handle.close());
    this.watchers.delete(sourceId);
  }

  destroy(): void {
    this.closed = true;
    for (const id of this.watchers.keys()) this.closeWatcher(id);
  }

  private watchSource(source: KnowledgeSource, refresh = false): void {
    if (this.closed || this.watchers.has(source.id)) return;
    const watcher: NonNullable<ReturnType<typeof this.watchers.get>> = { handles: [], pending: new Set() };
    this.watchers.set(source.id, watcher);
    const schedule = (file: string) => {
      if (this.watchers.get(source.id) !== watcher) return;
      watcher.pending.add(file);
      clearTimeout(watcher.timer);
      watcher.timer = setTimeout(() => {
        const changes = new Set(watcher.pending);
        watcher.pending.clear();
        void this.enqueue(async () => {
          if (this.watchers.get(source.id) !== watcher) return;
          if (changes.has(source.path) && source.kind === 'folder') {
            this.closeWatcher(source.id);
            this.watchSource(source);
          }
          await this.syncChangedFiles(source, changes);
        }).catch((error) => console.warn('知识库文件同步失败', error.message));
      }, 220);
    };
    const watch = (directory: string, recursive: boolean, listener: (event: string, filename: string | null) => void) => {
      try {
        const handle = fs.watch(directory, { recursive, persistent: false }, listener);
        handle.on('error', () => {
          handle.close();
          schedule(source.path);
        });
        watcher.handles.push(handle);
      } catch {}
    };
    watch(path.dirname(source.path), false, (event, filename) => {
      if (!filename || (filename === path.basename(source.path) && (source.kind === 'file' || event === 'rename'))) schedule(source.path);
    });
    if (source.kind === 'folder') {
      watch(source.path, true, (_event, filename) => {
        const pieces = filename?.split(/[\\/]/) ?? [];
        if (pieces.length > 6 || pieces.some((part) => part.startsWith('.') || SKIP_DIRS.has(part))) return;
        schedule(filename ? path.resolve(source.path, filename) : source.path);
      });
    }
    if (refresh) schedule(source.path);
  }

  private async syncChangedFiles(source: KnowledgeSource, changes: Set<string>): Promise<void> {
    if (this.closed || !this.sources.includes(source)) return;
    const versions = this.versions.get(source.id) ?? new Map(
      this.chunks.filter((chunk) => chunk.sourceId === source.id).map((chunk) => [chunk.sourcePath, ''])
    );
    const reconcile = changes.has(source.path) || [...changes].some((file) =>
      fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() ||
      [...versions.keys()].some((known) => known.startsWith(file + path.sep))
    );
    if (reconcile) {
      changes = new Set([...versions.keys(), ...this.collectCandidateFiles(source.path)]);
    }
    const updated = new Map<string, StoredChunk[]>();
    for (const file of changes) {
      const version = fileVersion(file);
      if (version === versions.get(file)) continue;
      if (!version) {
        if (versions.delete(file)) updated.set(file, []);
      } else if (versions.has(file) || versions.size < MAX_SOURCE_FILES) {
        const chunks = this.splitIntoChunks(source.id, file, await this.extractDocumentText(file));
        versions.set(file, version);
        updated.set(file, chunks);
      }
    }
    if (!updated.size || this.closed || !this.sources.includes(source)) return;
    this.versions.set(source.id, versions);
    const retained = this.chunks.filter((chunk) => chunk.sourceId !== source.id || !updated.has(chunk.sourcePath));
    const fresh = [...updated.values()].flat().slice(0, Math.max(0, MAX_CHUNKS - retained.length));
    this.chunks = [...retained, ...fresh];
    this.updateSourceCounts(source);
    this.save();
    this.notify();

    // Keyword search updates immediately. Embedding failures leave the fresh text searchable.
    const config = this.getAiConfig?.();
    if ((config || bundledEmbeddingReady()) && fresh.length) {
      void this.embedChunks(fresh, config).then(() => {
        if (this.closed || !this.sources.includes(source) || !fresh.some((chunk) => this.chunks.includes(chunk))) return;
        this.updateSourceCounts(source);
        this.save();
        this.notify();
      }).catch((error) => console.warn('知识库向量同步失败', error.message));
    }
  }

  private updateSourceCounts(source: KnowledgeSource): void {
    const chunks = this.chunks.filter((chunk) => chunk.sourceId === source.id);
    source.docCount = new Set(chunks.map((chunk) => chunk.sourcePath)).size;
    source.chunkCount = chunks.length;
    source.hasVectors = chunks.some((chunk) => Boolean(chunk.vector?.length));
    source.indexedAt = Date.now();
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

  private embeddingModel(config?: AIModelConfig): string | undefined {
    if (bundledEmbeddingReady()) return localEmbeddingVersion;
    if (!config || useBundledText(config) || allowBundledFallback(config) && providerUnavailable(config)) return;
    return createHash('sha256').update(JSON.stringify([
      config.provider, config.baseUrl, config.embeddingModel ?? (config.provider === 'ollama' ? 'nomic-embed-text' : 'text-embedding-v3')
    ])).digest('hex');
  }

  private migrateLocalVectors(): Promise<void> {
    if (this.closed || !bundledEmbeddingReady() || !this.chunks.some((chunk) => chunk.vectorModel !== localEmbeddingVersion)) return Promise.resolve();
    if (this.backfill) return this.backfill;
    const work = this.indexQueue.then(async () => {
      const stale = this.chunks.filter((chunk) => chunk.vectorModel !== localEmbeddingVersion).slice(0, 48);
      await this.embedChunks(stale);
      if (!this.closed && stale.some((chunk) => chunk.vectorModel === localEmbeddingVersion)) {
        this.save();
        this.onStatusChange?.(this.getStatus());
        const nextBatch = setTimeout(() => { void this.migrateLocalVectors(); }, 250);
        nextBatch.unref();
      }
    }).catch(() => {}).finally(() => { this.backfill = undefined; });
    this.indexQueue = this.backfill = work;
    return work;
  }

  resolveSource(chunkId: string): string | undefined {
    const chunk = this.chunks.find((item) => item.id === chunkId);
    const source = chunk && this.sources.find((item) => item.id === chunk.sourceId);
    if (!chunk || !source) return;
    try {
      const file = fs.realpathSync(chunk.sourcePath);
      const root = fs.realpathSync(source.path);
      if (!fileVersion(file)) return;
      if (fs.statSync(root).isFile()) return file === root ? file : undefined;
      const relative = path.relative(root, file);
      if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return file;
    } catch {}
  }

  private async fetchEmbeddingsBatch(
    texts: string[],
    aiConfig?: AIModelConfig,
    query = false
  ): Promise<number[][] | null> {
    if (bundledEmbeddingReady()) return embedLocally(texts, query);
    if (!aiConfig || texts.length === 0 || useBundledText(aiConfig) ||
        (allowBundledFallback(aiConfig) && providerUnavailable(aiConfig))) return null;
    try {
      if (aiConfig.provider === 'ollama') {
        const base = modelBaseUrl(aiConfig);
        base.pathname = base.pathname.replace(/\/$|\/v1$/g, '') + '/api/embeddings';
        const model = aiConfig.embeddingModel || 'nomic-embed-text';
        const vectors: number[][] = [];
        for (const t of texts) {
          const r = await modelFetch(base.href, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model, prompt: t.slice(0, 1500) })
          }, 2500);
          if (!r.ok) return null;
          const data = (await r.json()) as any;
          if (!Array.isArray(data.embedding)) return null;
          vectors.push(data.embedding.slice(0, 512).map((n: number) => Number(n.toFixed(4))));
        }
        return vectors;
      }

      if (!aiConfig.apiKey?.trim()) return null;
      const model = aiConfig.embeddingModel || 'text-embedding-v3';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aiConfig.apiKey}`
      };
      if (aiConfig.workspaceId) {
        headers['X-DashScope-WorkSpace'] = aiConfig.workspaceId;
      }

      const resp = await modelFetch(compatibleModelEndpoint(aiConfig, '/embeddings'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          input: texts.map((t) => t.slice(0, 1500))
        })
      }, 2500);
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

  private async embedChunks(chunks: StoredChunk[], config?: AIModelConfig): Promise<void> {
    const model = this.embeddingModel(config);
    if (!model) return;
    const limit = model === localEmbeddingVersion ? chunks.length : Math.min(chunks.length, 96);
    for (let offset = 0; offset < limit; offset += 8) {
      if (this.closed) return;
      const batch = chunks.slice(offset, Math.min(offset + 8, limit));
      const vectors = await this.fetchEmbeddingsBatch(batch.map((chunk) => `${chunk.heading}\n${chunk.text}`), config);
      if (!vectors) return;
      batch.forEach((chunk, index) => {
        if (vectors[index]?.length) {
          chunk.vector = vectors[index];
          chunk.vectorModel = model;
        }
      });
    }
  }

  addAndIndexSource(targetPath: string, aiConfig?: AIModelConfig): Promise<KnowledgeBaseStatus> {
    return this.enqueue(async () => {
      const resolved = path.resolve(targetPath);
      const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
      if (this.closed || !stat || (!stat.isDirectory() && !fileVersion(resolved))) return this.getStatus();
      const previous = this.sources.find((source) => source.path === resolved);
      const id = previous?.id ?? randomUUID();
      this.indexing = true;
      this.progressText = `正在扫描 ${path.basename(resolved)}…`;
      this.notify();
      try {
        const source: KnowledgeSource = {
          id, path: resolved, name: path.basename(resolved),
          kind: stat.isDirectory() ? 'folder' : 'file',
          docCount: 0, chunkCount: 0, indexedAt: Date.now(), hasVectors: false
        };
        const versions = new Map<string, string>();
        const chunks: StoredChunk[] = [];
        if (!previous) {
          this.sources.unshift(source);
          this.watchSource(source);
        }
        const files = this.collectCandidateFiles(resolved);
        const limit = Math.max(0, MAX_CHUNKS - this.chunks.filter((chunk) => chunk.sourceId !== id).length);
        const prevVersions = this.versions.get(id);
        const prevChunksByFile = new Map<string, StoredChunk[]>();
        if (prevVersions) {
          for (const ch of this.chunks) {
            if (ch.sourceId !== id) continue;
            const list = prevChunksByFile.get(ch.sourcePath) || [];
            list.push(ch);
            prevChunksByFile.set(ch.sourcePath, list);
          }
        }
        const newChunksToEmbed: StoredChunk[] = [];
        for (const file of files) {
          const version = fileVersion(file);
          if (!version) continue;
          const reused = prevVersions?.get(file) === version ? prevChunksByFile.get(file) : undefined;
          if (reused && reused.length > 0) {
            chunks.push(...reused);
            // Re-embed only if vectors were previously missing
            if (reused.some((c) => !c.vector?.length)) {
              newChunksToEmbed.push(...reused.filter((c) => !c.vector?.length));
            }
          } else {
            const fresh = this.splitIntoChunks(id, file, await this.extractDocumentText(file));
            chunks.push(...fresh);
            newChunksToEmbed.push(...fresh);
          }
          versions.set(file, version);
          if (chunks.length >= limit) break;
        }
        if ((aiConfig || bundledEmbeddingReady()) && newChunksToEmbed.length > 0) {
          await this.embedChunks(newChunksToEmbed.slice(0, limit), aiConfig);
        }
        if (this.closed || !this.sources.includes(previous ?? source)) return this.getStatus();
        this.chunks = this.chunks.filter((chunk) => chunk.sourceId !== id).concat(chunks.slice(0, limit));
        this.versions.set(id, versions);
        this.updateSourceCounts(previous ?? source);
        this.save();
      } finally {
        this.indexing = false;
        this.progressText = '';
        this.notify();
      }
      return this.getStatus();
    });
  }

  removeSource(sourceId: string): KnowledgeBaseStatus {
    this.closeWatcher(sourceId);
    this.versions.delete(sourceId);
    this.sources = this.sources.filter((source) => source.id !== sourceId);
    this.chunks = this.chunks.filter((chunk) => chunk.sourceId !== sourceId);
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
    if (query.trim()) await this.migrateLocalVectors();
    const chunks = this.chunks;
    if (!query.trim() || chunks.length === 0) return [];

    const qTokens = Array.from(new Set(tokenizeForBM25(query)));
    const N = chunks.length;
    const avgDl =
      chunks.reduce((acc, c) => acc + (c.tokens.length || 1), 0) / Math.max(1, N);

    // Document frequency per query token
    const df = new Map<string, number>();
    for (const qt of qTokens) df.set(qt, 0);
    for (const c of chunks) {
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
      const c = chunks[i];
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
    const model = this.embeddingModel(aiConfig);
    const anyVector = model && chunks.some((c) => c.vectorModel === model && c.vector?.length);
    if (anyVector) {
      const vecBatch = await this.fetchEmbeddingsBatch([query], aiConfig, true);
      if (vecBatch && vecBatch[0]) queryVec = vecBatch[0];
    }

    const specificTokens = qTokens.filter((token) => [...token].length > 1);
    const scored: KnowledgeChunkHit[] = [];
    for (let i = 0; i < N; i++) {
      const c = chunks[i];
      const normBm25 = maxBm25 > 0 ? bm25Raw[i] / maxBm25 : 0;
      const vecSim =
        queryVec && c.vectorModel === model && c.vector && c.vector.length === queryVec.length
          ? Math.max(0, cosineSimilarity(queryVec, c.vector))
          : 0;

      const usedHybrid = Boolean(queryVec && c.vectorModel === model && c.vector?.length === queryVec.length);
      const keywordCoverage = usedHybrid && model === localEmbeddingVersion
        ? specificTokens.filter((token) => c.tokens.includes(token)).length / Math.max(1, specificTokens.length)
        : 1;
      const finalScore = usedHybrid && model === localEmbeddingVersion ? vecSim * 0.78 + normBm25 * keywordCoverage * 0.22
        : usedHybrid ? vecSim * 0.55 + normBm25 * 0.45 : normBm25;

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
