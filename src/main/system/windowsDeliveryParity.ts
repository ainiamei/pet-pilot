import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WindowsFontMapping {
  requested: string;
  resolved: string;
  fallbackChain: string[];
  mapped: boolean;
}

export interface WindowsDeliveryToolchain {
  libreOfficePath?: string;
  wordPath?: string;
  powerPointPath?: string;
  excelPath?: string;
  odaFileConverterPath?: string;
  pythonPath?: string;
  hasPdfExport: boolean;
  hasNativeOffice: boolean;
  hasDwgConverter: boolean;
}

const MAC_TO_WIN_FONT_MAP: Record<string, { primary: string; chain: string[] }> = {
  'pingfang sc': { primary: 'Microsoft YaHei', chain: ['Microsoft YaHei', 'SimHei', 'DengXian', 'Arial'] },
  'pingfang tc': { primary: 'Microsoft JhengHei', chain: ['Microsoft JhengHei', 'Microsoft YaHei', 'Arial'] },
  'hiragino sans gb': { primary: 'Microsoft YaHei', chain: ['Microsoft YaHei', 'SimHei', 'Arial'] },
  'heiti sc': { primary: 'SimHei', chain: ['SimHei', 'Microsoft YaHei', 'Arial'] },
  'songti sc': { primary: 'SimSun', chain: ['SimSun', 'NSimSun', 'Microsoft YaHei'] },
  'kaiti sc': { primary: 'KaiTi', chain: ['KaiTi', 'Microsoft YaHei'] },
  'sf pro': { primary: 'Segoe UI', chain: ['Segoe UI', 'Calibri', 'Arial'] },
  'sf pro display': { primary: 'Segoe UI', chain: ['Segoe UI', 'Calibri', 'Arial'] },
  'sf pro text': { primary: 'Segoe UI', chain: ['Segoe UI', 'Calibri', 'Arial'] },
  'helvetica neue': { primary: 'Arial', chain: ['Arial', 'Segoe UI', 'Calibri'] },
  'helvetica': { primary: 'Arial', chain: ['Arial', 'Segoe UI'] },
  'menlo': { primary: 'Consolas', chain: ['Consolas', 'Cascadia Mono', 'Courier New'] },
  'sf mono': { primary: 'Cascadia Mono', chain: ['Cascadia Mono', 'Consolas', 'Courier New'] }
};

/**
 * Maps macOS-centric font names used in templates/presentations to standard Windows
 * Office/PDF fonts so rendered Word, PPT, and PDF outputs avoid tofu glyphs or font overhang.
 */
export function resolveWindowsFontFallback(requestedFont: string): WindowsFontMapping {
  const clean = String(requestedFont || '').trim();
  const key = clean.toLowerCase();
  const hit = MAC_TO_WIN_FONT_MAP[key];
  if (hit) {
    return {
      requested: clean,
      resolved: hit.primary,
      fallbackChain: hit.chain,
      mapped: true
    };
  }
  if (!clean) {
    return {
      requested: '',
      resolved: 'Microsoft YaHei',
      fallbackChain: ['Microsoft YaHei', 'Segoe UI', 'Arial'],
      mapped: true
    };
  }
  return {
    requested: clean,
    resolved: clean,
    fallbackChain: [clean, 'Microsoft YaHei', 'Segoe UI', 'Arial'],
    mapped: false
  };
}

/**
 * Normalizes a Windows path for Office/PDF/DWG CLI tools, adding `\\?\` extended-length
 * prefix automatically when an absolute drive path exceeds 248 characters (MAX_PATH safety).
 */
export function normalizeWindowsDeliveryPath(rawPath: string, opts?: { addLongPathPrefix?: boolean }): string {
  const normalized = String(rawPath || '').trim().replace(/\//g, '\\');
  if (!normalized) return '';
  if (opts?.addLongPathPrefix !== false && /^[a-zA-Z]:\\/.test(normalized) && normalized.length >= 248 && !normalized.startsWith('\\\\?\\')) {
    return `\\\\?\\${normalized}`;
  }
  return normalized;
}

/**
 * Discovers installed Office, LibreOffice, CAD/DWG converters, and Python runtimes on Windows
 * without hardcoding a single drive letter or user directory.
 */
export function discoverWindowsDeliveryToolchain(opts?: {
  env?: Record<string, string | undefined>;
  existsSync?: (p: string) => boolean;
}): WindowsDeliveryToolchain {
  const env = opts?.env ?? process.env;
  const exists = opts?.existsSync ?? fs.existsSync;
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA || 'C:\\Users\\Default\\AppData\\Local';

  const firstExisting = (candidates: string[]): string | undefined => {
    for (const c of candidates) {
      if (c && exists(c)) return c;
    }
    return undefined;
  };

  const libreOfficePath = firstExisting([
    path.win32.join(pf, 'LibreOffice', 'program', 'soffice.exe'),
    path.win32.join(pf86, 'LibreOffice', 'program', 'soffice.exe'),
    path.win32.join(localAppData, 'Programs', 'LibreOffice', 'program', 'soffice.exe')
  ]);

  const officeRoots = [
    path.win32.join(pf, 'Microsoft Office', 'root', 'Office16'),
    path.win32.join(pf86, 'Microsoft Office', 'root', 'Office16'),
    path.win32.join(pf, 'Microsoft Office', 'Office16'),
    path.win32.join(pf86, 'Microsoft Office', 'Office16')
  ];

  const wordPath = firstExisting(officeRoots.map((r) => path.win32.join(r, 'WINWORD.EXE')));
  const powerPointPath = firstExisting(officeRoots.map((r) => path.win32.join(r, 'POWERPNT.EXE')));
  const excelPath = firstExisting(officeRoots.map((r) => path.win32.join(r, 'EXCEL.EXE')));

  const odaFileConverterPath = firstExisting([
    path.win32.join(pf, 'ODA', 'ODAFileConverter', 'ODAFileConverter.exe'),
    path.win32.join(pf, 'ODA', 'ODAFileConverter 25.12.0', 'ODAFileConverter.exe'),
    path.win32.join(pf86, 'ODA', 'ODAFileConverter', 'ODAFileConverter.exe')
  ]);

  const pythonPath = firstExisting([
    path.win32.join(localAppData, 'Programs', 'Python', 'Python312', 'python.exe'),
    path.win32.join(localAppData, 'Programs', 'Python', 'Python311', 'python.exe'),
    path.win32.join(pf, 'Python312', 'python.exe'),
    path.win32.join(pf, 'Python311', 'python.exe')
  ]);

  return {
    libreOfficePath,
    wordPath,
    powerPointPath,
    excelPath,
    odaFileConverterPath,
    pythonPath,
    hasPdfExport: Boolean(libreOfficePath || (wordPath && powerPointPath)),
    hasNativeOffice: Boolean(wordPath || powerPointPath || excelPath),
    hasDwgConverter: Boolean(odaFileConverterPath)
  };
}
