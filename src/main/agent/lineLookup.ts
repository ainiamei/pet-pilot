import path from 'node:path';

export interface LineLookup {
  file: string;
  line: number | 'last';
  width: number;
  label?: string;
}

function positive(raw: string) {
  const digit = (value: string) => '零一二三四五六七八九'.indexOf(value);
  if (/^[1-9]\d{0,6}$/u.test(raw)) return Number(raw);
  const parts = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(raw);
  if (parts) return (parts[1] ? digit(parts[1]) : 1) * 10 + (parts[2] ? digit(parts[2]) : 0);
  return raw.length === 1 ? digit(raw) : -1;
}

// Only literal extraction from one explicitly named file. Do not infer paths,
// units, arithmetic, ranges or output constraints from the model's arguments.
export function parseLineLookup(prompt: string, cwd: string): LineLookup | undefined {
  const source =
    /^(?:(?:请|帮我)\s*)?(?:(?:读取|查看|查一下|读出|提取|从)\s*)?(?:(?:本地)?文件\s*)?([\w\p{Script=Han}./-]+\.(?:txt|md|csv|tsv|log))\s*(.+)$/iu.exec(
      prompt.trim()
    );
  if (!source || source[1].split('/').includes('..')) return;
  const text = source[2].replace(/[ \t]/gu, '').replace(/[，,。？?]/gu, '');
  const requested =
    /(?:仅|只)(?:需)?(?:输出|回复|回答|返回|答)(?:该行的?)?([\d一二三四五六七八九十]{1,3})位(数字|数|编号|代码)(?:不要解释)?$/u;
  const marker = /(?:第([\d一二三四五六七八九十]{1,7})行|最后一行|末行)(?:中|里)?(?:的)?/u.exec(text);
  if (!marker) return;
  const rest = text.replace(marker[0], '');
  const format = requested.exec(rest);
  if (!format) return;
  const field = /^(?:的)?(?:(项目编号|批次编号|物料编号|编号|代码|序号)(?:是多少|是什么)?)?$/u.exec(
    rest.slice(0, format.index)
  );
  const line = marker[1] ? positive(marker[1]) : 'last';
  const width = positive(format[1]);
  if (!field || (line !== 'last' && line < 1) || width < 1 || width > 64) return;
  const label = field[1] ?? (format[2] === '编号' || format[2] === '代码' ? format[2] : undefined);
  return { file: path.resolve(cwd, source[1]), line, width, label };
}

// Resolve against the original line, never a rendered tool header, excerpt or
// model reply. Keep leading zeros. Multiple possible values need further review.
export function lineValue(lookup: LineLookup, line: string): string | undefined {
  const candidates = [...line.matchAll(/[0-9]+/gu)].filter((match) => match[0].length === lookup.width);
  if (candidates.length !== 1) return;
  const value = candidates[0];
  const prefix = line.slice(0, value.index);
  const suffix = line.slice(value.index + value[0].length);
  if (/[a-zA-Z_+\-]$|\d[.,]$/u.test(prefix) || /^[a-zA-Z_%]|^[.,]\d/u.test(suffix)) return;
  if (lookup.label && !prefix.replace(/[\s:：=]+$/u, '').endsWith(lookup.label)) return;
  return value[0];
}
