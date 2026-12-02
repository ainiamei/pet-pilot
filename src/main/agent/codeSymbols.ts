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

/** Compiler-backed queries. A file is selected explicitly so homonyms never resolve by guesswork. */
export function queryCodeSymbols(workspace: string, query: SymbolQuery) {
  if (!query.file?.trim()) throw new Error('请指定工作区内的源码文件。');
  const root = fs.realpathSync(workspace);
  const file = fs.realpathSync(path.resolve(root, query.file));
  if (!within(root, file) || !/\.[cm]?[jt]sx?$/.test(file) || !fs.statSync(file).isFile()) {
    throw new Error('请选择工作区内的 JavaScript 或 TypeScript 源码。');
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
