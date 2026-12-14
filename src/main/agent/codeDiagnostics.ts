import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

export interface DiagnosticItem {
  file: string;
  line: number;
  column: number;
  severity: 'error' | 'warning';
  code: string;
  message: string;
  source: 'typescript' | 'json' | 'python' | 'go' | 'swift';
}

export interface CodeDiagnosticsResult {
  ok: boolean;
  totalErrors: number;
  totalWarnings: number;
  durationMs: number;
  filesChecked: string[];
  items: DiagnosticItem[];
  summary: string;
}

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

function assertInsideWorkspace(workspaceDir: string, filePath: string): { abs: string; rel: string } {
  const root = path.resolve(workspaceDir);
  const abs = path.resolve(root, filePath);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`拒绝诊断工作区外文件：${filePath}`);
  }
  return { abs, rel: rel.replace(/\\/g, '/') };
}

function loadTsCompilerOptions(workspaceDir: string): ts.CompilerOptions {
  const base: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: false
  };
  const tsconfigPath = ts.findConfigFile(workspaceDir, ts.sys.fileExists, 'tsconfig.json');
  if (!tsconfigPath) return base;
  try {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (read.error || !read.config) return base;
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(tsconfigPath));
    return {
      ...base,
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true
    };
  } catch {
    return base;
  }
}

function diagnoseTypeScriptFiles(workspaceDir: string, targets: Array<{ abs: string; rel: string }>): DiagnosticItem[] {
  if (targets.length === 0) return [];
  const options = loadTsCompilerOptions(workspaceDir);
  const rootNames = targets.map((t) => t.abs);
  const program = ts.createProgram(rootNames, options);
  const items: DiagnosticItem[] = [];

  for (const target of targets) {
    const sf = program.getSourceFile(target.abs);
    if (!sf) continue;
    const isJs = /\.[cm]?jsx?$/i.test(target.abs);
    const diags = [
      ...program.getSyntacticDiagnostics(sf),
      ...(isJs ? [] : program.getSemanticDiagnostics(sf))
    ];
    for (const d of diags) {
      if (d.category !== ts.DiagnosticCategory.Error && d.category !== ts.DiagnosticCategory.Warning) continue;
      let line = 1;
      let column = 1;
      if (d.file && typeof d.start === 'number') {
        const pos = d.file.getLineAndCharacterOfPosition(d.start);
        line = pos.line + 1;
        column = pos.character + 1;
      }
      items.push({
        file: target.rel,
        line,
        column,
        severity: d.category === ts.DiagnosticCategory.Warning ? 'warning' : 'error',
        code: `TS${d.code}`,
        message: ts.flattenDiagnosticMessageText(d.messageText, ' '),
        source: 'typescript'
      });
    }
  }
  return items;
}

function diagnoseJsonFile(target: { abs: string; rel: string }): DiagnosticItem[] {
  const raw = fs.readFileSync(target.abs, 'utf-8');
  try {
    JSON.parse(raw);
    return [];
  } catch (err: any) {
    const msg = String(err?.message || err);
    const posMatch = /position\s+(\d+)/i.exec(msg);
    let line = 1;
    let column = 1;
    if (posMatch) {
      const idx = parseInt(posMatch[1], 10);
      const before = raw.slice(0, idx);
      const lines = before.split('\n');
      line = lines.length;
      column = lines[lines.length - 1].length + 1;
    }
    return [{ file: target.rel, line, column, severity: 'error', code: 'JSON_SYNTAX', message: msg, source: 'json' }];
  }
}

function diagnosePythonFile(target: { abs: string; rel: string }): DiagnosticItem[] {
  const pyBin = ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'].find((p) => fs.existsSync(p));
  if (!pyBin) return [];
  const checker =
    'import ast, json, sys\n' +
    'try:\n' +
    '    src = open(sys.argv[1], "r", encoding="utf-8").read()\n' +
    '    ast.parse(src, filename=sys.argv[1])\n' +
    '    print("[]")\n' +
    'except SyntaxError as e:\n' +
    '    print(json.dumps([{"line": e.lineno or 1, "col": e.offset or 1, "msg": e.msg or str(e)}]))\n';
  try {
    const out = execFileSync(pyBin, ['-c', checker, target.abs], { encoding: 'utf-8', timeout: 5000 });
    const parsed = JSON.parse(out.trim() || '[]') as Array<{ line: number; col: number; msg: string }>;
    return parsed.map((e) => ({
      file: target.rel,
      line: e.line || 1,
      column: e.col || 1,
      severity: 'error',
      code: 'PY_SYNTAX',
      message: e.msg,
      source: 'python'
    }));
  } catch {
    return [];
  }
}

function diagnoseSwiftFile(target: { abs: string; rel: string }): DiagnosticItem[] {
  if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/swiftc')) return [];
  try {
    execFileSync('/usr/bin/swiftc', ['-parse', target.abs], { encoding: 'utf-8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] });
    return [];
  } catch (err: any) {
    const stderr = String(err?.stderr || '');
    const items: DiagnosticItem[] = [];
    for (const line of stderr.split(/\r?\n/)) {
      const m = /:(\d+):(\d+):\s*(error|warning):\s*(.+)$/.exec(line);
      if (m) {
        items.push({
          file: target.rel,
          line: parseInt(m[1], 10),
          column: parseInt(m[2], 10),
          severity: m[3] === 'warning' ? 'warning' : 'error',
          code: 'SWIFT',
          message: m[4].trim(),
          source: 'swift'
        });
      }
    }
    return items;
  }
}

/**
 * Runs fast, single-file / multi-file compiler diagnostics across TS/JS, JSON, Python, and Swift
 * so the coding agent gets millisecond-level line/column feedback without running a full build.
 */
export function getCodeDiagnostics(workspaceDir: string, files: string[]): CodeDiagnosticsResult {
  const t0 = Date.now();
  const root = path.resolve(workspaceDir);
  const resolved: Array<{ abs: string; rel: string; ext: string }> = [];
  const items: DiagnosticItem[] = [];

  for (const rawFile of files.slice(0, 20)) {
    const { abs, rel } = assertInsideWorkspace(root, rawFile);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      items.push({
        file: rel,
        line: 1,
        column: 1,
        severity: 'error',
        code: 'ENOENT',
        message: `文件不存在：${rel}`,
        source: 'typescript'
      });
      continue;
    }
    resolved.push({ abs, rel, ext: path.extname(abs).toLowerCase() });
  }

  const tsTargets = resolved.filter((r) => TS_JS_EXTS.has(r.ext));
  if (tsTargets.length > 0) {
    items.push(...diagnoseTypeScriptFiles(root, tsTargets));
  }

  for (const r of resolved) {
    if (r.ext === '.json') items.push(...diagnoseJsonFile(r));
    else if (r.ext === '.py') items.push(...diagnosePythonFile(r));
    else if (r.ext === '.swift') items.push(...diagnoseSwiftFile(r));
  }

  const totalErrors = items.filter((i) => i.severity === 'error').length;
  const totalWarnings = items.filter((i) => i.severity === 'warning').length;
  const durationMs = Date.now() - t0;
  const filesChecked = resolved.map((r) => r.rel);

  const lines = items
    .slice(0, 40)
    .map((i) => `- [${i.severity.toUpperCase()} ${i.code}] ${i.file}:${i.line}:${i.column} · ${i.message}`);

  const summary =
    items.length === 0
      ? `✅ 实时诊断通过（检查 ${filesChecked.length} 个文件，0 错误，耗时 ${durationMs}ms）`
      : [
          `⚠️ 实时诊断发现 ${totalErrors} 个错误 / ${totalWarnings} 个警告（检查 ${filesChecked.length} 个文件，耗时 ${durationMs}ms）：`,
          ...lines
        ].join('\n');

  return {
    ok: totalErrors === 0,
    totalErrors,
    totalWarnings,
    durationMs,
    filesChecked,
    items,
    summary
  };
}
