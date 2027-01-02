import path from 'node:path';
import { allowedMentionFile } from '../../shared/contextMention';
import { isCommentPath } from '../../shared/fileReview';
import { sourceFileName } from '../store/fileVersionGuard';
import type { TurnSources } from './sourceReferences';

const textFile = /\.(?:txt|md|markdown|ini|toml|properties|cfg|ya?ml)$/iu;
const codeFile =
  /\.(?:[mc]?[jt]sx?|json|pyi?|rs|go|swift|java|kt|cs|cpp|cc|c|h|hpp|rb|php|vue|svelte|html|s?css|less|sh|ps1|dart|scala|lua|sql)$/iu;
const readVerb =
  /^(?:请帮我|请|帮我)?\s*(?:读取|读出|查看|查一下|查阅|看看|看一下|读一下|核对|对照|比较|比对|对比|总结|概括|解释|分析|检查|(?:please\s+)?(?:read|compare|summarize|explain|inspect|check)\b)(?:一下)?\s*/iu;
const separator = /^\s*(?:、|，|,|以及|和|与|及|\band\b|\bvs\.?(?=\s))\s*/iu;
const fileToken =
  /^(?:"([^"\n]+)"|“([^”\n]+)”|\x60([^\x60\n]+)\x60|《([^》\n]+)》|([^\s,，、；;。！？?<>|"“”\x60]+?\.[a-z0-9]{1,12})(?=$|[，,、。；;！？?\s]|以及|和|与|及|里|中|的|[.]$))/iu;
const extraTask =
  /(?:写入|生成|上传|发送|压缩|另存|导出|改成|更新|替换|执行|运行|创建|修改|编辑|删除|重命名|安装|提交|修复|重构|新增|制作|发布|保存|汇总成|联网|搜索|其他文件|其它文件|依赖项|关联文件|不要读|不读|忽略|无需|示例|假设|例如|举例|不用工具|不.{0,5}工具|@file:|:\/\/|\b(?:create|edit|update|delete|send|upload|run|execute|write|ignore|except|example|fix|refactor|search|save|no tools)\b)/iu;

export interface NamedSources {
  names: string[];
  fields?: string[];
  compare: boolean;
}

function explicitFields(tail: string): string[] | undefined {
  const match =
    /^(?:中|里)?(?:的)?\s*(?:[,，]\s*)?(?:分别)?(?:列出|比较|核对|对比|比对|对照|给出|列举|提取|显示|查看)?\s*(?:各自的|两者的|其中的|字段)?\s*([\p{L}\p{N}_.、和与-]{1,100}?)(?:是否一致|是否相同|有何不同|分别是多少|分别是什么|有什么区别|是多少|是什么)?[。？！?]?$/u.exec(
      tail
    );
  if (!match) return;
  const fields = match[1].split(/[、和与]/u);
  if (fields.length > 4 || new Set(fields).size !== fields.length) return;
  if (
    fields.some(
      (field) =>
        !/^[\p{L}_][\p{L}\p{N}._-]{0,31}$/u.test(field) ||
        /差异|区别|不同|内容|变化|逻辑|代码实现|原因|用途|是否|什么|多少|哪些|行|前后|结果|摘要|要点|说明|要求|数据|总结|解释|并|再|然后|所有|找出|告诉|怎么|核对|列出|比较|分析|优缺点|异同|表现|优劣|思路|风险点|建议|哪个好|哪个更|相似|共同点|结构|特点|格式|关键|整体|方案|改动|各自|两个|有哪些|有没有|主要|全部|每个|详细|具体|为什么|差别/u.test(
          field
        )
    )
  )
    return;
  return fields;
}

/** Only explicitly listed, workspace-relative source names can become obligations.
 * Never search the disk for a basename, derive names from model output or parse
 * a code block, a tool instruction inside a file, or a compound job. */
export function namedSources(prompt: string): NamedSources | undefined {
  if (prompt.length > 2048 || /[\r\n\u0000]|@file:|:\/\//u.test(prompt)) return;
  let remaining = prompt.trim();
  const verb = readVerb.exec(remaining)?.[0];
  if (!verb && !remaining.startsWith('本地文件')) return;
  remaining = remaining
    .slice(verb?.length ?? 0)
    .replace(/^(?:工作区(?:中|里)?的?|本地文件|文件)(?:\s+|(?=["“\x60《]))/u, '');
  const names: string[] = [];
  for (;;) {
    const token = fileToken.exec(remaining);
    if (!token) return;
    const name = (token[1] ?? token[2] ?? token[3] ?? token[4] ?? token[5])
      .replace(/\\/gu, '/')
      .replace(/^\.\//u, '');
    if (
      (!textFile.test(name) && !codeFile.test(name)) ||
      !allowedMentionFile(name) ||
      !isCommentPath(name) ||
      names.includes(name) ||
      names.length === 8
    )
      return;
    names.push(name);
    remaining = remaining.slice(token[0].length).trim();
    const join = separator.exec(remaining);
    if (!join || !fileToken.test(remaining.slice(join[0].length))) break;
    remaining = remaining.slice(join[0].length);
  }
  if (extraTask.test(remaining) || /[\\/]|[.][a-z]{1,10}\b|\x60|[“”"《》]/iu.test(remaining)) return;
  const compare = /对比|比对|比较|对照|核对|是否一致|是否相同|有何不同|有什么区别|compare/i.test(
    (verb ?? '') + remaining
  );
  const fields =
    names.length > 1 &&
    names.every((name) => textFile.test(name)) &&
    (compare || /分别(?:列出|给出|提取|显示)/u.test(remaining))
      ? explicitFields(remaining)
      : undefined;
  return { names, fields, compare };
}

export class SourceCoverage {
  private readonly required = new Map<string, string>();
  private readonly received = new Set<string>();
  private readonly missingLines = new Map<string, number>();

  constructor(
    request: NamedSources,
    private readonly cwd: string,
    workspace: string
  ) {
    for (const name of request.names) {
      const file = path.resolve(cwd, name);
      if (!sourceFileName(workspace, file)) throw Error('指定文件不在可核对的工作区范围内。');
      this.required.set(file, name);
    }
  }

  obligations() {
    const missing = [...this.required]
      .filter(([file]) => !this.received.has(file))
      .map(([file, name]) => {
        const line = this.missingLines.get(file);
        return '文件「' + name + '」' + (line ? '第 ' + line + ' 行' : '');
      });
    return missing.length ? [{ source: missing.join('、'), tools: ['read_file'] }] : [];
  }

  assertTarget(raw: unknown) {
    if (typeof raw !== 'string' || !this.required.has(path.resolve(this.cwd, raw))) {
      throw Error('本次只核对用户点名的文件，请按原路径读取。');
    }
  }

  read(file: string, sources: TurnSources) {
    this.assertTarget(file);
    if (this.received.has(file) && !sources.current(file)) throw Error('文件已变化，请重新核对。');
    const text = sources.read(file);
    if (text === undefined) throw Error('无法核对指定的工作区文本文件，请检查文件路径、编码和大小。');
    return text;
  }

  record(data: unknown) {
    if (
      !data ||
      typeof data !== 'object' ||
      !('filePath' in data) ||
      typeof data.filePath !== 'string' ||
      !('startLine' in data) ||
      typeof data.startLine !== 'number' ||
      !('endLine' in data) ||
      typeof data.endLine !== 'number' ||
      !(data.startLine >= 1 && data.endLine >= data.startLine)
    )
      return;
    if (!this.required.has(data.filePath) || this.received.has(data.filePath)) return false;
    if ('missingLine' in data && typeof data.missingLine === 'number') {
      this.missingLines.set(data.filePath, data.missingLine);
      return false;
    }
    this.received.add(data.filePath);
    return true;
  }

  stale(sources: TurnSources) {
    return [...this.required]
      .filter(([file]) => this.received.has(file) && !sources.current(file))
      .map(([, name]) => name);
  }
}
