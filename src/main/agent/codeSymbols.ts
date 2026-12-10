import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export interface SymbolQuery {
  action: 'symbols' | 'definition' | 'references' | 'calls' | 'rename';
  file: string;
  line?: number;
  column?: number;
}

function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

const MULTI_LANG_EXTS: Record<string, string[]> = {
  '.py': ['.py'],
  '.go': ['.go'],
  '.rs': ['.rs'],
  '.swift': ['.swift']
};

const MULTI_LANG_SKIP = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  '.build'
]);

const SYMBOL_PATTERNS: Record<string, Array<{ kind: string; re: RegExp }>> = {
  '.py': [
    { kind: 'class', re: /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/ },
    { kind: 'function', re: /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\b/ }
  ],
  '.go': [
    { kind: 'type', re: /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/ },
    { kind: 'function', re: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/ }
  ],
  '.rs': [
    { kind: 'struct', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)\b/ },
    { kind: 'function', re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b/ }
  ],
  '.swift': [
    { kind: 'class', re: /^\s*(?:public|private|internal|fileprivate|open|final|\s)*(?:class|struct|enum|protocol|actor)\s+([A-Za-z_][A-Za-z0-9_]*)\b/ },
    { kind: 'function', re: /^\s*(?:public|private|internal|fileprivate|open|static|class|override|\s)*func\s+([A-Za-z_][A-Za-z0-9_]*)\b/ }
  ]
};

function collectLangFiles(root: string, exts: string[]): string[] {
  const results: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 7 || results.length >= 2000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 2000) break;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!MULTI_LANG_SKIP.has(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile() && exts.includes(path.extname(entry.name).toLowerCase())) {
        results.push(full);
      }
    }
  };
  walk(root, 0);
  return results;
}

function extractSymbolsFromText(
  relFile: string,
  ext: string,
  text: string
): Array<{ name: string; kind: string; file: string; line: number; column: number; length: number }> {
  const patterns = SYMBOL_PATTERNS[ext] || [];
  const lines = text.split(/\r?\n/);
  const items: Array<{ name: string; kind: string; file: string; line: number; column: number; length: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    for (const p of patterns) {
      const m = lineText.match(p.re);
      if (m?.[1]) {
        const name = m[1];
        const colIdx = lineText.indexOf(name);
        items.push({
          name,
          kind: p.kind,
          file: relFile,
          line: i + 1,
          column: Math.max(1, colIdx + 1),
          length: name.length
        });
        break;
      }
    }
  }
  return items;
}

function identifierAtPosition(text: string, line1: number, col1: number): string {
  const lines = text.split(/\r?\n/);
  const lineText = lines[line1 - 1];
  if (lineText === undefined) throw new Error('行号超出文件范围。');
  const idx = Math.max(0, Math.min(lineText.length - 1, col1 - 1));
  let start = idx;
  let end = idx;
  const isIdent = (ch: string) => /[A-Za-z0-9_]/.test(ch);
  while (start > 0 && isIdent(lineText[start - 1])) start--;
  while (end < lineText.length && isIdent(lineText[end])) end++;
  const token = lineText.slice(start, end);
  if (!token) throw new Error('指定行列处未找到标识符，请使用 symbols 返回的行号与列号。');
  return token;
}

function queryMultiLangSymbols(root: string, file: string, ext: string, query: SymbolQuery) {
  const text = fs.readFileSync(file, 'utf-8');
  const rel = path.relative(root, file);
  if (query.action === 'symbols') {
    const items = extractSymbolsFromText(rel, ext, text).slice(0, 160);
    return { items, limited: items.length === 160, language: ext.slice(1) };
  }

  const line = query.line ?? 0;
  const column = query.column ?? 0;
  if (!Number.isInteger(line) || !Number.isInteger(column) || line < 1 || column < 1) {
    throw new Error('请使用 symbols 结果中的 1 起始行号和列号。');
  }
  const ident = identifierAtPosition(text, line, column);
  const peers = collectLangFiles(root, MULTI_LANG_EXTS[ext] || [ext]);

  if (query.action === 'definition') {
    const definitions: Array<{ name: string; kind: string; file: string; line: number; column: number; length: number }> = [];
    for (const f of peers) {
      try {
        const syms = extractSymbolsFromText(path.relative(root, f), ext, fs.readFileSync(f, 'utf-8'));
        for (const s of syms) {
          if (s.name === ident) definitions.push(s);
        }
      } catch {}
    }
    return { definitions: definitions.slice(0, 40), typeDefinitions: [] };
  }

  if (query.action === 'references') {
    const re = new RegExp(`\\b${ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    const references: Array<{ file: string; line: number; column: number; length: number; write: boolean }> = [];
    for (const f of peers) {
      try {
        const fLines = fs.readFileSync(f, 'utf-8').split(/\r?\n/);
        const fRel = path.relative(root, f);
        for (let i = 0; i < fLines.length; i++) {
          re.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = re.exec(fLines[i])) !== null) {
            references.push({
              file: fRel,
              line: i + 1,
              column: m.index + 1,
              length: ident.length,
              write: false
            });
            if (references.length >= 200) break;
          }
          if (references.length >= 200) break;
        }
      } catch {}
    }
    return { references, total: references.length };
  }

  throw new Error(`${ext} 多语言索引暂仅支持 symbols / definition / references 查询。`);
}

/** Compiler-backed (TS/JS) + Multi-Language (Python/Go/Rust/Swift) symbol queries. */
export function queryCodeSymbols(workspace: string, query: SymbolQuery) {
  if (!query.file?.trim()) throw new Error('请指定工作区内的源码文件。');
  const root = fs.realpathSync(workspace);
  const file = fs.realpathSync(path.resolve(root, query.file));
  if (!within(root, file) || !fs.statSync(file).isFile()) {
    throw new Error('请选择工作区内的源码文件。');
  }
  const ext = path.extname(file).toLowerCase();
  if (MULTI_LANG_EXTS[ext]) {
    return queryMultiLangSymbols(root, file, ext, query);
  }
  if (!/\.[cm]?[jt]sx?$/.test(file)) {
    throw new Error('请选择工作区内的 JavaScript、TypeScript、Python、Go、Rust 或 Swift 源码。');
  }
  const config = ts.findConfigFile(path.dirname(file), (name) => within(root, name) && fs.existsSync(name));
  const fallback: ts.CompilerOptions = {
    allowJs: true, checkJs: true, jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022
  };
  const parsed = config && ts.getParsedCommandLineOfConfigFile(config, { allowJs: true }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (error) => {
      throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
    }
  });
  const sourceRoot = config ? path.dirname(config) : root;
  const files = parsed ? parsed.fileNames.filter((name) => within(root, name)) :
    ts.sys.readDirectory(sourceRoot, ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
      ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/out/**', '**/coverage/**'], undefined, 8);
  if (files.length > 8000) throw new Error('源码超过 8,000 个文件，请在目标子项目中运行符号查询。');
  const service = ts.createLanguageService({
    getCompilationSettings: () => parsed ? { ...parsed.options, noEmit: true } : fallback,
    getScriptFileNames: () => [...new Set([file, ...files])],
    getScriptVersion: () => '0',
    getScriptSnapshot: (name) => {
      const source = ts.sys.readFile(name);
      return source === undefined ? undefined : ts.ScriptSnapshot.fromString(source);
    },
    getCurrentDirectory: () => sourceRoot,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists, realpath: ts.sys.realpath,
    getDirectories: ts.sys.getDirectories
  });
  try {
    const program = service.getProgram();
    const source = program?.getSourceFile(file);
    if (!source) throw new Error('无法在项目中加载源码。');
    const site = (name: string, span: ts.TextSpan) => {
      const doc = program?.getSourceFile(name);
      if (!doc) return undefined;
      const { line, character } = doc.getLineAndCharacterOfPosition(span.start);
      return { file: within(root, name) ? path.relative(root, name) : name,
        line: line + 1, column: character + 1, length: span.length };
    };
    if (query.action === 'symbols') {
      const items: Array<{ name: string; kind: string; file?: string; line?: number; column?: number; length?: number }> = [];
      const visit = (item: ts.NavigationTree) => {
        if (item.nameSpan) items.push({ name: item.text, kind: item.kind, ...site(file, item.nameSpan) });
        if (items.length >= 160) return;
        for (const child of item.childItems ?? []) {
          if (items.length >= 160) break;
          visit(child);
        }
      };
      for (const item of service.getNavigationTree(file).childItems ?? []) {
        if (items.length === 160) break;
        visit(item);
      }
      return { items, limited: items.length === 160 };
    }
    const line = (query.line ?? 0) - 1;
    const column = (query.column ?? 0) - 1;
    const starts = source.getLineStarts();
    const length = (starts[line + 1] ?? source.text.length) - (starts[line] ?? 0);
    if (!Number.isInteger(line) || !Number.isInteger(column) || line < 0 || line >= starts.length || column < 0 || column >= length) {
      throw new Error('请使用 symbols 结果中的 1 起始行号和列号。');
    }
    const position = starts[line] + column;
    switch (query.action) {
      case 'definition': {
        const map = (defs: readonly ts.DefinitionInfo[] | undefined) => (defs ?? []).slice(0, 40).map((d) =>
          ({ name: d.name, kind: d.kind, ...site(d.fileName, d.textSpan) }));
        return { definitions: map(service.getDefinitionAtPosition(file, position)),
          typeDefinitions: map(service.getTypeDefinitionAtPosition(file, position)) };
      }
      case 'references': {
        const items = (service.getReferencesAtPosition(file, position) ?? []).filter((item) => within(root, item.fileName));
        return { references: items.slice(0, 200).map((item) =>
          ({ ...site(item.fileName, item.textSpan), write: item.isWriteAccess })), total: items.length };
      }
      case 'rename': {
        const info = service.getRenameInfo(file, position, { allowRenameOfImportPath: false });
        if (!info.canRename) return { reason: info.localizedErrorMessage };
        const items = (service.findRenameLocations(file, position, false, false, { providePrefixAndSuffixTextForRename: true }) ?? [])
          .filter((item) => within(root, item.fileName));
        return { name: info.displayName, locations: items.slice(0, 200).map((item) =>
          ({ ...site(item.fileName, item.textSpan), prefix: item.prefixText, suffix: item.suffixText })), total: items.length };
      }
      case 'calls': {
        const call = (item: ts.CallHierarchyItem) => ({ name: item.name, ...site(item.file, item.selectionSpan) });
        const items = service.prepareCallHierarchy(file, position);
        return { symbols: (Array.isArray(items) ? items : items ? [items] : []).map(call),
          incoming: service.provideCallHierarchyIncomingCalls(file, position).slice(0, 100).map((c) =>
            ({ from: call(c.from), sites: c.fromSpans.map((span) => site(c.from.file, span)) })),
          outgoing: service.provideCallHierarchyOutgoingCalls(file, position).slice(0, 100).map((c) =>
            ({ to: call(c.to), sites: c.fromSpans.map((span) => site(file, span)) })) };
      }
      default: throw new Error('未知符号查询。');
    }
  } finally {
    service.dispose();
  }
}
