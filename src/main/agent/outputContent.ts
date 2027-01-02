import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import type { OutputContentRule, RequirementResult, TaskRequirements } from '../../shared/types';
import { officeFormat, readOfficeBody } from '../office/officeFile';
import { readPdfBody } from '../office/pdfDelivery';
import { fileVersion } from './taskChecks';
import { assertTaskPath } from './taskPath';

const maxTextBytes = 8 * 1024 * 1024;
const normal = (text: string) => text.replace(/\r\n/g, '\n');

function matches(body: string, rule: OutputContentRule) {
  const text = normal(rule.text);
  switch (rule.kind) {
    case 'exact':
      return body === text;
    case 'includes':
      return body.includes(text);
    case 'excludes':
      return !body.includes(text);
    default:
      return false;
  }
}

function describe(rule: OutputContentRule) {
  const snippet = rule.text.length > 55 ? rule.text.slice(0, 54) + '…' : rule.text;
  const verb = { exact: '与指定内容一致', includes: '须包含', excludes: '不得包含' }[rule.kind];
  return verb + '「' + snippet.replaceAll('\n', '↵') + '」';
}

export function assertOutputContent(requirements: TaskRequirements, file: string, body: string | null) {
  for (const rule of requirements.outputContent ?? []) {
    if (path.relative(rule.path, file) !== '') continue;
    if (body === null || !matches(normal(body), rule)) {
      throw new Error(path.basename(file) + ' 正文未通过用户要求，未执行。正文' + describe(rule) + '。');
    }
  }
}

async function bodyText(workspace: string, file: string) {
  assertTaskPath(workspace, file);
  const entry = await lstat(file, { bigint: true });
  const version = fileVersion(entry);
  if (!version) throw new Error('无法核验非普通文件。');
  let body: string;
  if (/\.pdf$/iu.test(file)) {
    body = await readPdfBody(file, maxTextBytes);
  } else if (officeFormat(file)) {
    body = await readOfficeBody(file, maxTextBytes);
  } else {
    if (entry.size > BigInt(maxTextBytes)) throw new Error('文件过大。');
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      if (fileVersion(await handle.stat({ bigint: true })) !== version) throw new Error('文件已变化。');
      const bytes = Buffer.alloc(Number(entry.size));
      const read = await handle.read(bytes, 0, bytes.length, 0);
      if (read.bytesRead !== bytes.length || bytes.includes(0)) throw new Error('文件未完整读取。');
      body = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } finally {
      await handle.close();
    }
  }
  assertTaskPath(workspace, file);
  if (!body || fileVersion(await lstat(file, { bigint: true })) !== version)
    throw new Error('正文不可用或已变化。');
  return normal(body);
}

/** Never accept a negative match based on a partial preview or unreadable document. */
export async function assessOutputContent(
  requirements: TaskRequirements,
  workspace: string,
  verified: ReadonlySet<string>
) {
  const groups = new Map<string, OutputContentRule[]>();
  for (const rule of requirements.outputContent ?? []) {
    const rules = groups.get(rule.path) ?? [];
    rules.push(rule);
    groups.set(rule.path, rules);
  }
  const rows: RequirementResult[] = [];
  for (const [file, rules] of groups) {
    const body = verified.has(file) ? await bodyText(workspace, file).catch(() => undefined) : undefined;
    for (const rule of rules) {
      const passed = body !== undefined && matches(body, rule);
      const failure = !verified.has(file)
        ? '尚未确认本轮交付的文件。'
        : body === undefined
          ? '正文为空、无法完整读取或读取时文件发生变化。'
          : {
              exact: '实际正文与指定内容不一致。',
              includes: '缺少指定文字。',
              excludes: '仍包含禁止出现的文字。'
            }[rule.kind];
      rows.push({
        label: '正文 ' + path.relative(workspace, file) + ' · ' + describe(rule),
        passed,
        contentPath: file,
        ...(!passed ? { detail: failure } : {})
      });
    }
  }
  return rows;
}
