import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PdfExtractionResult {
  ok: boolean;
  text: string;
  pageCount: number;
  ocrPages: number;
  engine: 'pdfkit_vision' | 'pdftotext' | 'node_fallback' | 'none';
}

const MAC_PDFKIT_VISION_SWIFT = `
import Foundation
import PDFKit
import Vision
import AppKit

let args = CommandLine.arguments
guard args.count >= 4 else { exit(2) }
let pdfPath = args[1]
let maxPages = max(1, Int(args[2]) ?? 30)
let enableOcr = (args[3] == "1")

guard let doc = PDFDocument(url: URL(fileURLWithPath: pdfPath)) else {
  print("{\\"ok\\":false,\\"pageCount\\":0,\\"ocrPages\\":0,\\"text\\":\\"\\"}")
  exit(0)
}

let total = doc.pageCount
let limit = min(total, maxPages)
var parts: [String] = []
var ocrPages = 0

func ocrCGImage(_ cgImage: CGImage) -> String {
  let req = VNRecognizeTextRequest()
  req.recognitionLevel = .accurate
  req.usesLanguageCorrection = true
  req.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
  let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
  do {
    try handler.perform([req])
    guard let obs = req.results else { return "" }
    return obs.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\\n")
  } catch {
    return ""
  }
}

for i in 0..<limit {
  guard let page = doc.page(at: i) else { continue }
  var pageText = (page.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  if pageText.count < 12 && enableOcr {
    let bounds = page.bounds(for: .mediaBox)
    let scale = max(1.0, min(2.5, 1600.0 / max(1.0, bounds.width)))
    let size = NSSize(width: max(600, bounds.width * scale), height: max(600, bounds.height * scale))
    let thumb = page.thumbnail(of: size, for: .mediaBox)
    var rect = NSRect(origin: .zero, size: thumb.size)
    if let cg = thumb.cgImage(forProposedRect: &rect, context: nil, hints: nil) {
      let ocrText = ocrCGImage(cg).trimmingCharacters(in: .whitespacesAndNewlines)
      if !ocrText.isEmpty {
        pageText = ocrText
        ocrPages += 1
      }
    }
  }
  if !pageText.isEmpty {
    parts.append("--- 第 \\(i + 1) 页 ---\\n" + pageText)
  }
}

let payload: [String: Any] = [
  "ok": true,
  "pageCount": total,
  "ocrPages": ocrPages,
  "text": parts.joined(separator: "\\n\\n")
]
if let data = try? JSONSerialization.data(withJSONObject: payload),
   let json = String(data: data, encoding: .utf8) {
  print(json)
}
`;

/**
 * Pure-Node lightweight PDF literal string extractor fallback (when PDFKit & pdftotext are unavailable).
 */
export function extractPdfTextNodeFallback(filePath: string): string {
  try {
    const buf = fs.readFileSync(filePath);
    const latin = buf.toString('latin1');
    const chunks: string[] = [];
    const literalRegex = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*(?:Tj|'|")/g;
    let match: RegExpExecArray | null;
    while ((match = literalRegex.exec(latin)) !== null && chunks.length < 4000) {
      const cleaned = match[1]
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '')
        .replace(/\\t/g, ' ')
        .replace(/\\\(/g, '(')
        .replace(/\\\)/g, ')')
        .replace(/\\\\/g, '\\')
        .trim();
      if (cleaned.length >= 2 && /[A-Za-z0-9\u4e00-\u9fa5]/.test(cleaned)) {
        chunks.push(cleaned);
      }
    }
    return chunks.join(' ').replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

/**
 * Unified, high-reliability PDF text & scanned-page OCR extractor shared across
 * Knowledge Base RAG, Document Template Extractor, File Pipeline, and read_file.
 *
 * Strategy:
 * 1. macOS: Native Swift PDFKit page-by-page text extraction + automatic Apple Vision
 *    OCR (`VNRecognizeTextRequest`) on any page with an empty/image-only text layer!
 * 2. Cross-platform fallback: `pdftotext` CLI.
 * 3. Last resort: Pure-Node PDF literal stream parser.
 */
export async function extractPdfTextUniversal(
  filePath: string,
  opts?: { maxPages?: number; enableOcr?: boolean; maxChars?: number }
): Promise<PdfExtractionResult> {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, text: '', pageCount: 0, ocrPages: 0, engine: 'none' };
  }

  const maxPages = Math.max(1, Math.min(80, opts?.maxPages ?? 30));
  const enableOcr = opts?.enableOcr !== false;
  const maxChars = Math.max(2000, Math.min(200_000, opts?.maxChars ?? 120_000));

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/swift')) {
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/swift',
        ['-e', MAC_PDFKIT_VISION_SWIFT, filePath, String(maxPages), enableOcr ? '1' : '0'],
        { timeout: enableOcr ? 60_000 : 20_000, maxBuffer: 12 * 1024 * 1024 }
      );
      const rawLine = stdout.trim().split('\n').pop() || '';
      if (rawLine.startsWith('{')) {
        const parsed = JSON.parse(rawLine) as {
          ok?: boolean;
          pageCount?: number;
          ocrPages?: number;
          text?: string;
        };
        if (parsed.ok) {
          return {
            ok: true,
            text: String(parsed.text || '').slice(0, maxChars),
            pageCount: Number(parsed.pageCount || 0),
            ocrPages: Number(parsed.ocrPages || 0),
            engine: 'pdfkit_vision'
          };
        }
      }
    } catch {}
  }

  for (const bin of ['/opt/homebrew/bin/pdftotext', '/usr/local/bin/pdftotext', 'pdftotext']) {
    try {
      const { stdout } = await execFileAsync(bin, [filePath, '-'], {
        timeout: 20_000,
        maxBuffer: 10 * 1024 * 1024
      });
      if (stdout && stdout.trim()) {
        return {
          ok: true,
          text: stdout.trim().slice(0, maxChars),
          pageCount: 1,
          ocrPages: 0,
          engine: 'pdftotext'
        };
      }
    } catch {}
  }

  const fallback = extractPdfTextNodeFallback(filePath).slice(0, maxChars);
  return {
    ok: fallback.length > 0,
    text: fallback,
    pageCount: fallback.length > 0 ? 1 : 0,
    ocrPages: 0,
    engine: fallback.length > 0 ? 'node_fallback' : 'none'
  };
}
