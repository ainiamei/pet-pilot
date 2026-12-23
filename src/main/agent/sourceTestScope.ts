import { realpathSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';
import path from 'node:path';
import { captureFileVersion } from '../store/fileVersionGuard';
import { npmInvocation, projectDirectory, scriptName } from './projectContext';
import { assertTaskPath } from './taskPath';

export interface SourceTestReport {
  cwd: string;
  command: string;
  output: string;
}

// Expand only literal, local script aliases. Never execute the manifest or
// guess which branch of a shell expression actually produced a passing line.
function scripts(root: string) {
  const chunks: Buffer[] = [];
  const file = path.join(root, 'package.json');
  const version = captureFileVersion(file, { realPath: file, maxBytes: 1024 * 1024, chunks });
  if (!version.exists) return;
  const config: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (
    config &&
    typeof config === 'object' &&
    'scripts' in config &&
    config.scripts &&
    typeof config.scripts === 'object' &&
    !Array.isArray(config.scripts)
  )
    return new Map<string, unknown>(Object.entries(config.scripts));
}

function words(command: string) {
  if (command.length > 4096 || /[\x00-\x1f;&|<>$\x60%!]/u.test(command)) return;
  const tokens = command.match(/"[^"]*"|'[^']*'|[^\s'"]+/gu);
  if (!tokens || tokens.length > 128 || tokens.join(' ') !== command.trim().replace(/\s+/gu, ' ')) return;
  return tokens;
}

function invocation(root: string, command: string) {
  const seen = new Set<string>();
  let manifest: ReturnType<typeof scripts>;
  while (true) {
    const tokens = words(npmInvocation(command));
    if (!tokens) return;
    const script = scriptName(tokens.join(' '));
    if (!script) return tokens;
    if (seen.has(script) || seen.size >= 8) return;
    seen.add(script);
    manifest ??= scripts(root);
    const body = manifest?.get(script);
    if (typeof body !== 'string' || manifest?.has('pre' + script) || manifest?.has('post' + script)) return;
    const args = tokens.slice(['run', 'run-script'].includes(tokens[1]) ? 3 : 2);
    if (args[0] === '--') args.shift();
    command = body + ' ' + args.join(' ');
  }
}

// Match the built-in Node discovery convention. A 'tests' or 'spec'
// directory alone does not make arbitrary scripts discoverable.
function autoDiscovered(file: string) {
  const parts = file.split('/');
  const name = parts.pop() ?? '';
  if (parts.includes('node_modules') || file.split('/').some((part) => part.startsWith('.'))) return false;
  if (!/\.[cm]?[jt]s$/u.test(name)) return false;
  return parts.includes('test') || /^(?:test(?:-.*)?|.*[-_.]test)\.[cm]?[jt]s$/u.test(name);
}

function literal(token: string) {
  return /^['"]/u.test(token) ? token.slice(1, -1) : token;
}

function nodeSelection(tokens: string[]) {
  if (tokens[0] !== '--test') {
    // A project can launch a node:test file directly.
    const entry = tokens[0] && literal(tokens[0]);
    if (entry && !entry.startsWith('-') && /\.[cm]?[jt]s$/u.test(entry)) {
      return (file: string) => file === entry.replace(/^\.\//u, '');
    }
    return;
  }
  const patterns: string[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--test-reporter' && ['spec', 'tap'].includes(tokens[i + 1])) {
      i++;
      continue;
    }
    if (
      /^--(?:test-reporter=(?:spec|tap)|test-(?:concurrency|timeout)=\d+|experimental-strip-types|enable-source-maps)$/u.test(
        token
      )
    )
      continue;
    const value = literal(token);
    if (!value || value.startsWith('-') || path.isAbsolute(value) || /[{}()]/u.test(value)) return;
    const normalized = value.replaceAll('\\', '/').replace(/^\.\//u, '');
    if (normalized.split('/').includes('..')) return;
    // POSIX npm uses sh, which expands unquoted ** like * before Node sees it.
    patterns.push(
      process.platform !== 'win32' && value === token ? normalized.replaceAll('**', '*') : normalized
    );
  }
  if (!patterns.length) return autoDiscovered;
  return (file: string) => patterns.some((pattern) => path.posix.matchesGlob(file, pattern));
}

/** Require a named pass in the current runner's report. Exit code, shell
 * command echoes, comments, skips and duplicate titles cannot prove coverage. */
function passedTitles(report: string) {
  const titles = new Map<string, number>();
  for (const line of stripVTControlCharacters(report).split(/\r?\n/u)) {
    const pass = /^\s*(?:ok\s+\d+\s*-\s*|[✔✓]\s+|--- PASS:\s+)(.+?)\s*$/u.exec(line);
    if (!pass) continue;
    const skipped = /\s+#\s*(?:skip|todo)\b/iu.exec(pass[1]);
    const name = pass[1]
      .slice(0, skipped?.index)
      .replace(/\s+(?:\([\d.]+\s*m?s\)|[\d.]+\s*m?s)$/u, '')
      .trim();
    titles.set(name, skipped ? Infinity : (titles.get(name) ?? 0) + 1);
  }
  return titles;
}

function reportedSuite(args: string[], output: string) {
  const runner = args[0] === 'npx' ? args[1] : args[0];
  if (runner !== 'jest' && runner !== 'vitest') return;
  const titles = new Map<string, string>();
  let current: string | undefined;
  for (const line of stripVTControlCharacters(output).split(/\r?\n/u)) {
    if (/^PASS\s+/u.test(line)) {
      current = /^PASS\s+(.+?\.[cm]?[jt]sx?)(?:\s+\(.*\))?\s*$/u.exec(line)?.[1];
      continue;
    }
    const pass = /^\s*[✔✓]\s+(.+?)\s*$/u.exec(line);
    if (!pass) continue;
    const name = pass[1].replace(/\s+(?:\([\d.]+\s*m?s\)|[\d.]+\s*m?s)$/u, '').trim();
    const group = runner === 'vitest' ? name.split(' > ') : [current, name];
    const file = group[0];
    const title = group.at(-1);
    if (!file || !title || group.length < 2) continue;
    titles.set(title, titles.has(title) ? '' : file.replaceAll('\\', '/').replace(/^\.\//u, ''));
  }
  return (file: string, name: string) => titles.get(name) === file;
}

/** Runner paths come from the linked, untruncated terminal receipt. Never
 * combine a file match from one command with the output of another. */
export function testScope(workspace: string, report: SourceTestReport) {
  try {
    const cwd = realpathSync.native(report.cwd);
    const base = realpathSync.native(workspace);
    assertTaskPath(base, cwd);
    const root = scriptName(report.command) ? projectDirectory(cwd, base) : cwd;
    const tokens = invocation(root, report.command);
    if (!tokens) return;
    const [binary, ...args] = tokens;
    let includes: ((file: string, name: string) => boolean) | undefined;
    if (/^node(?:\.exe)?$/u.test(binary)) includes = nodeSelection(args);
    else if (
      binary === 'go' &&
      args[0] === 'test' &&
      args.slice(1).every((arg) => ['-v', '-count=1', '.', './...'].includes(arg))
    ) {
      includes = (file) => file.endsWith('_test.go') && (!file.includes('/') || args.includes('./...'));
    }
    const titles = includes && passedTitles(report.output);
    includes ??= reportedSuite(tokens, report.output);
    if (!includes) return;
    const match = includes;
    return (file: string, name: string) => {
      try {
        const relative = path.relative(root, realpathSync.native(file)).split(path.sep).join('/');
        return (
          !relative.startsWith('../') &&
          !path.isAbsolute(relative) &&
          (!titles || titles.get(name) === 1) &&
          match(relative, name)
        );
      } catch {
        return false;
      }
    };
  } catch {
    return;
  }
}
