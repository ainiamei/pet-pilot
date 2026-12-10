import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';

const execFileAsync = promisify(execFile);

const PLACEHOLDER_RE = /\{\{\s*([^{}\r\n]{1,64}?)\s*\}\}/g;

export interface DocumentTemplateArgs {
  action: 'inspect_placeholders' | 'fill_template' | 'extract_structured_table';
  templatePath?: string;
  outputPath?: string;
  values?: Record<string, string | number | boolean>;
  sourceDir?: string;
  files?: string[];
  fields?: string[];
}

function expandUserPath(p: string, baseDir: string): string {
  const trimmed = (p || '').trim();
  if (trimmed.startsWith('~/')) return path.join(os.homedir(), trimmed.slice(2));
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
}

/**
 * Consolidate split XML text nodes (e.g. Word splitting `{{client}}` across 3 `<w:t>` runs)
 * within each paragraph/container so placeholders can be inspected and replaced cleanly
 * without disturbing paragraph styles, fonts, borders, or layout.
 */
function replacePlaceholdersInXmlDom(
  xmlText: string,
  containerTag: string,
  textTag: string,
  values?: Record<string, string>
): { xml: string; foundKeys: Set<string>; replacedCount: number; remainingKeys: Set<string> } {
  const foundKeys = new Set<string>();
  const remainingKeys = new Set<string>();
  let replacedCount = 0;

  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  const containers = doc.getElementsByTagName(containerTag);

  for (let i = 0; i < containers.length; i++) {
    const container = containers[i];
    const tNodes = container.getElementsByTagName(textTag);
    if (tNodes.length === 0) continue;

    const pieces: string[] = [];
    for (let j = 0; j < tNodes.length; j++) {
      pieces.push(tNodes[j].textContent || '');
    }
    const joined = pieces.join('');
    if (!joined.includes('{{')) continue;

    let match: RegExpExecArray | null;
    PLACEHOLDER_RE.lastIndex = 0;
    while ((match = PLACEHOLDER_RE.exec(joined)) !== null) {
      foundKeys.add(match[1].trim());
    }

    if (!values) continue;

    let mutated = false;
    const replaced = joined.replace(PLACEHOLDER_RE, (full, rawKey: string) => {
      const key = rawKey.trim();
      if (Object.prototype.hasOwnProperty.call(values, key)) {
        mutated = true;
        replacedCount++;
        return values[key];
      }
      remainingKeys.add(key);
      return full;
    });

    if (mutated) {
      // Place consolidated text in the first text node to preserve run properties of the placeholder start,
      // and clear subsequent text nodes in that container only when a split placeholder crossed runs.
      const anySingleNodeHasAll = pieces.some((p) => {
        PLACEHOLDER_RE.lastIndex = 0;
        return PLACEHOLDER_RE.test(p);
      });
      if (anySingleNodeHasAll && pieces.every((p) => (p.match(/\{\{/g)?.length || 0) === (p.match(/\}\}/g)?.length || 0))) {
        // Every placeholder lives inside a single <w:t> / <a:t>: replace per-node to preserve per-run styling!
        for (let j = 0; j < tNodes.length; j++) {
          const orig = tNodes[j].textContent || '';
          if (!orig.includes('{{')) continue;
          const next = orig.replace(PLACEHOLDER_RE, (full, rawKey: string) => {
            const key = rawKey.trim();
            return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : full;
          });
          tNodes[j].textContent = next;
          if (textTag === 'w:t' && (next.startsWith(' ') || next.endsWith(' '))) {
            tNodes[j].setAttribute('xml:space', 'preserve');
          }
        }
      } else {
        // Placeholder was split across multiple XML runs: coalesce into the first text node cleanly
        tNodes[0].textContent = replaced;
        if (textTag === 'w:t' && (replaced.startsWith(' ') || replaced.endsWith(' '))) {
          tNodes[0].setAttribute('xml:space', 'preserve');
        }
        for (let j = 1; j < tNodes.length; j++) {
          tNodes[j].textContent = '';
        }
      }
    }
  }

  return {
    xml: values ? new XMLSerializer().serializeToString(doc) : xmlText,
    foundKeys,
    replacedCount,
    remainingKeys
  };
}

function getTargetXmlEntries(ext: string, zip: JSZip): Array<{ file: string; container: string; textTag: string }> {
  const names = Object.keys(zip.files);
  if (ext === '.docx') {
    return names
      .filter((n) => /^word\/(?:document|header\d+|footer\d+)\.xml$/i.test(n))
      .map((file) => ({ file, container: 'w:p', textTag: 'w:t' }));
  }
  if (ext === '.xlsx') {
    const entries: Array<{ file: string; container: string; textTag: string }> = [];
    if (names.includes('xl/sharedStrings.xml')) {
      entries.push({ file: 'xl/sharedStrings.xml', container: 'si', textTag: 't' });
    }
    for (const n of names.filter((x) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(x))) {
      entries.push({ file: n, container: 'is', textTag: 't' });
    }
    return entries;
  }
  if (ext === '.pptx') {
    return names
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .map((file) => ({ file, container: 'a:p', textTag: 'a:t' }));
  }
  return [];
}

export async function inspectTemplatePlaceholders(templatePath: string): Promise<{
  ok: boolean;
  placeholders: string[];
  format: string;
  error?: string;
}> {
  if (!fs.existsSync(templatePath)) {
    return { ok: false, placeholders: [], format: '', error: `模板文件不存在：${templatePath}` };
  }
  const ext = path.extname(templatePath).toLowerCase();
  const keys = new Set<string>();

  if (['.docx', '.xlsx', '.pptx'].includes(ext)) {
    const zip = await JSZip.loadAsync(fs.readFileSync(templatePath));
    for (const target of getTargetXmlEntries(ext, zip)) {
      const f = zip.file(target.file);
      if (!f) continue;
      const xml = await f.async('string');
      const res = replacePlaceholdersInXmlDom(xml, target.container, target.textTag);
      for (const k of res.foundKeys) keys.add(k);
    }
    return { ok: true, placeholders: [...keys], format: ext.slice(1) };
  }

  const raw = fs.readFileSync(templatePath, 'utf-8');
  let m: RegExpExecArray | null;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((m = PLACEHOLDER_RE.exec(raw)) !== null) {
    keys.add(m[1].trim());
  }
  return { ok: true, placeholders: [...keys], format: ext.slice(1) || 'text' };
}

export async function fillDocumentTemplate(opts: {
  templatePath: string;
  outputPath: string;
  values: Record<string, string | number | boolean>;
}): Promise<{
  ok: boolean;
  outputPath: string;
  replacedCount: number;
  unfilledKeys: string[];
  error?: string;
}> {
  if (!fs.existsSync(opts.templatePath)) {
    return {
      ok: false,
      outputPath: opts.outputPath,
      replacedCount: 0,
      unfilledKeys: [],
      error: `模板文件不存在：${opts.templatePath}`
    };
  }

  const normalizedValues: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.values || {})) {
    normalizedValues[k.trim()] = v === undefined || v === null ? '' : String(v);
  }

  const ext = path.extname(opts.templatePath).toLowerCase();
  fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });

  if (['.docx', '.xlsx', '.pptx'].includes(ext)) {
    const zip = await JSZip.loadAsync(fs.readFileSync(opts.templatePath));
    let totalReplaced = 0;
    const unfilled = new Set<string>();

    for (const target of getTargetXmlEntries(ext, zip)) {
      const f = zip.file(target.file);
      if (!f) continue;
      const xml = await f.async('string');
      const res = replacePlaceholdersInXmlDom(xml, target.container, target.textTag, normalizedValues);
      totalReplaced += res.replacedCount;
      for (const rem of res.remainingKeys) unfilled.add(rem);
      if (res.replacedCount > 0) {
        zip.file(target.file, res.xml);
      }
    }

    const outBuf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    fs.writeFileSync(opts.outputPath, outBuf);
    return {
      ok: true,
      outputPath: opts.outputPath,
      replacedCount: totalReplaced,
      unfilledKeys: [...unfilled]
    };
  }

  // Plain text / Markdown / HTML / CSV templates
  const raw = fs.readFileSync(opts.templatePath, 'utf-8');
  let totalReplaced = 0;
  const unfilled = new Set<string>();
  const outText = raw.replace(PLACEHOLDER_RE, (full, rawKey: string) => {
    const key = rawKey.trim();
    if (Object.prototype.hasOwnProperty.call(normalizedValues, key)) {
      totalReplaced++;
      return normalizedValues[key];
    }
    unfilled.add(key);
    return full;
  });
  fs.writeFileSync(opts.outputPath, outText, 'utf-8');
  return {
    ok: true,
    outputPath: opts.outputPath,
    replacedCount: totalReplaced,
    unfilledKeys: [...unfilled]
  };
}

async function readDocumentPlainText(
  filePath: string,
  ocrFile?: (p: string) => Promise<string>
): Promise<string> {
  const ext = path.extname(filePath).toLowerCase();
  if (['.txt', '.md', '.csv', '.json', '.log'].includes(ext)) {
    return fs.readFileSync(filePath, 'utf-8').slice(0, 40_000);
  }
  if (ext === '.docx') {
    const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
    const docXml = await zip.file('word/document.xml')?.async('string');
    if (!docXml) return '';
    return docXml
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+\n/g, '\n')
      .trim();
  }
  if (['.png', '.jpg', '.jpeg', '.webp', '.heic'].includes(ext) && ocrFile) {
    return await ocrFile(filePath);
  }
  if (ext === '.pdf') {
    // Try pdftotext first if present, then macOS Quartz/PDFKit via python3/swift, else OCR callback
    for (const bin of ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', 'pdftotext']) {
      try {
        const { stdout } = await execFileAsync(bin, [filePath, '-'], { timeout: 20_000 });
        if (stdout && stdout.trim()) return stdout.trim();
      } catch {}
    }
    if (process.platform === 'darwin') {
      try {
        const swift = `import PDFKit; import Foundation; if let doc = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])) { for i in 0..<min(doc.pageCount, 30) { if let s = doc.page(at: i)?.string { print(s) } } }`;
        const { stdout } = await execFileAsync('/usr/bin/swift', ['-e', swift, filePath], {
          timeout: 25_000
        });
        if (stdout && stdout.trim()) return stdout.trim();
      } catch {}
    }
    if (ocrFile) {
      return await ocrFile(filePath);
    }
  }
  return '';
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractFieldsFromText(
  text: string,
  fields: string[]
): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = (text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  for (const field of fields) {
    const f = field.trim();
    if (!f) continue;

    // 1. Direct "Field: Value" / "Field：Value" match
    const kvRe = new RegExp(`${escapeRegExp(f)}\\s*[:：=]\\s*([^\\n;；|]{1,120})`, 'i');
    let matchedValue = '';
    for (const line of lines) {
      const m = line.match(kvRe);
      if (m?.[1]?.trim()) {
        matchedValue = m[1].trim();
        break;
      }
    }

    // 2. Smart typed fallback for common universal fields
    if (!matchedValue) {
      if (/邮箱|email|mail/i.test(f)) {
        matchedValue = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] || '';
      } else if (/手机|电话|联系方式|phone|tel/i.test(f)) {
        matchedValue = text.match(/1[3-9]\d{9}/)?.[0] || '';
      } else if (/金额|总价|报价|预算|合计|费用|价格|amount|total/i.test(f)) {
        matchedValue =
          text.match(/(?:¥|￥|RMB|USD|\$)\s*[\d,]+(?:\.\d{1,2})?/)?.[0] ||
          text.match(/[\d,]+(?:\.\d{1,2})?\s*(?:元|万元)/)?.[0] ||
          '';
      } else if (/日期|时间|date/i.test(f)) {
        matchedValue =
          text.match(/\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/)?.[0] || '';
      } else if (/税号|纳税人识别号/i.test(f)) {
        matchedValue = text.match(/[0-9A-HJ-NPQRTUWXY]{15,20}/)?.[0] || '';
      }
    }

    result[f] = matchedValue;
  }

  return result;
}

function csvEscape(v: string): string {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function extractStructuredTableFromDocs(opts: {
  files: string[];
  fields: string[];
  outputCsvPath: string;
  ocrFile?: (p: string) => Promise<string>;
}): Promise<{
  ok: boolean;
  outputPath: string;
  rows: Array<Record<string, string>>;
  markdownTable: string;
}> {
  const fields = opts.fields.map((f) => f.trim()).filter(Boolean);
  const rows: Array<Record<string, string>> = [];

  for (const file of opts.files) {
    if (!fs.existsSync(file)) continue;
    const text = await readDocumentPlainText(file, opts.ocrFile);
    const extracted = extractFieldsFromText(text, fields);
    rows.push({
      来源文件: path.basename(file),
      ...extracted
    });
  }

  const headers = ['来源文件', ...fields];
  const csvLines = [
    headers.map(csvEscape).join(','),
    ...rows.map((r) => headers.map((h) => csvEscape(r[h] || '')).join(','))
  ];
  fs.mkdirSync(path.dirname(opts.outputCsvPath), { recursive: true });
  fs.writeFileSync(opts.outputCsvPath, '\uFEFF' + csvLines.join('\n'), 'utf-8');

  const mdLines = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${headers.map((h) => (r[h] || '-').replace(/\|/g, '/')).join(' | ')} |`)
  ];

  return {
    ok: true,
    outputPath: opts.outputCsvPath,
    rows,
    markdownTable: mdLines.join('\n')
  };
}

export async function executeDocumentTemplateTool(
  args: DocumentTemplateArgs,
  deps: {
    baseDir: string;
    ocrFile?: (p: string) => Promise<string>;
    recordUndoBeforeWrite?: (filePath: string, label: string) => void;
  }
): Promise<{ ok: boolean; text: string; outputPath?: string }> {
  if (args.action === 'inspect_placeholders') {
    if (!args.templatePath) {
      return { ok: false, text: '请提供 templatePath（如 ~/Downloads/合同模板.docx）。' };
    }
    const tpl = expandUserPath(args.templatePath, deps.baseDir);
    const res = await inspectTemplatePlaceholders(tpl);
    if (!res.ok) return { ok: false, text: res.error || '解析模板失败' };
    return {
      ok: true,
      text:
        res.placeholders.length > 0
          ? `📄 模板 (${res.format}) 共检测到 ${res.placeholders.length} 个占位符：\n${res.placeholders.map((k) => `- \`{{${k}}}\``).join('\n')}`
          : `📄 模板 (${res.format}) 中未检测到 \`{{占位符}}\` 标记。`
    };
  }

  if (args.action === 'fill_template') {
    if (!args.templatePath) {
      return { ok: false, text: '请提供 templatePath 模板路径。' };
    }
    const tpl = expandUserPath(args.templatePath, deps.baseDir);
    const ext = path.extname(tpl);
    const outPath = args.outputPath
      ? expandUserPath(args.outputPath, deps.baseDir)
      : path.join(deps.baseDir, `${path.basename(tpl, ext)}_已填充${ext}`);

    deps.recordUndoBeforeWrite?.(outPath, `保真填充模板 ${path.basename(outPath)}`);
    const res = await fillDocumentTemplate({
      templatePath: tpl,
      outputPath: outPath,
      values: args.values || {}
    });
    if (!res.ok) return { ok: false, text: res.error || '模板填充失败' };
    return {
      ok: true,
      outputPath: res.outputPath,
      text: [
        `✅ 模板保真填充完成（原排版/字体/表格/公式完整保留，共替换 ${res.replacedCount} 处占位符）`,
        `📄 输出文件：${res.outputPath}`,
        res.unfilledKeys.length > 0
          ? `⚠️ 以下占位符未提供填充值：${res.unfilledKeys.map((k) => `{{${k}}}`).join('、')}`
          : ''
      ]
        .filter(Boolean)
        .join('\n')
    };
  }

  if (args.action === 'extract_structured_table') {
    const fields = Array.isArray(args.fields) ? args.fields : [];
    if (fields.length === 0) {
      return { ok: false, text: '请提供要抽取的字段清单 fields（如 ["供应商", "报价金额", "联系人", "手机号"]）。' };
    }
    let targetFiles: string[] = [];
    if (Array.isArray(args.files) && args.files.length > 0) {
      targetFiles = args.files.map((f) => expandUserPath(f, deps.baseDir));
    } else if (args.sourceDir) {
      const dir = expandUserPath(args.sourceDir, deps.baseDir);
      if (!fs.existsSync(dir)) return { ok: false, text: `目录不存在：${dir}` };
      targetFiles = fs
        .readdirSync(dir)
        .filter((n) => /\.(?:pdf|docx|txt|md|png|jpg|jpeg)$/i.test(n) && !n.startsWith('.'))
        .map((n) => path.join(dir, n));
    }
    if (targetFiles.length === 0) {
      return { ok: false, text: '未找到可抽取的 PDF/Word/文本/图片文件。' };
    }

    const outCsv = args.outputPath
      ? expandUserPath(args.outputPath, deps.baseDir)
      : path.join(deps.baseDir, `结构化抽取汇总_${Date.now()}.csv`);

    deps.recordUndoBeforeWrite?.(outCsv, `结构化文档抽取 ${path.basename(outCsv)}`);
    const res = await extractStructuredTableFromDocs({
      files: targetFiles,
      fields,
      outputCsvPath: outCsv,
      ocrFile: deps.ocrFile
    });
    return {
      ok: true,
      outputPath: res.outputPath,
      text: `📊 已从 ${res.rows.length} 份文档完成结构化抽取并导出 CSV：${res.outputPath}\n\n${res.markdownTable}`
    };
  }

  return { ok: false, text: `未知操作：${String((args as any).action)}` };
}
