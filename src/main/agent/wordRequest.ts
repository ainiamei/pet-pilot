import path from 'node:path';
import { lstatSync } from 'node:fs';
import type { ChatMessage } from '../../shared/types';
import type { WordChange, WordSource } from '../../shared/wordRevision';
import { captureFileVersion } from '../store/fileVersionGuard';

export const wordLimit = 16 * 1024 * 1024;
export type WordRequest =
  | { source: WordSource; changes: WordChange[]; filename?: string }
  | { clarify: string };
const quoted = /“([^”\n\r]*)”|「([^」\n\r]*)」|"([^"\n\r]*)"|‘([^’\n\r]*)’|『([^』\n\r]*)』/gu;
const changeVerb = /改为|改成|改到|换成|替换为|替换成|修改为|更新为|调整为|更正为|更改为/u;
const hint =
  '请用引号标明原文和新文字，例如「把“周一”改成“周二”」。表格可以指定行和列，例如「把表格中“南仓”这一行的“负责人”从“周宁”改为“陈安”」。';

export function wordSource(file: string, attachmentId?: string): WordSource {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (
    !path.isAbsolute(file) ||
    !file.toLowerCase().endsWith('.docx') ||
    !info?.isFile() ||
    info.nlink !== 1n ||
    info.size > BigInt(wordLimit)
  )
    throw Error('请添加一份不超过 16 MB 的本地 DOCX 原稿，不支持链接。');
  const version = captureFileVersion(file, undefined, info);
  if (!version.exists) throw Error('未找到原稿。');
  return { file, attachmentId, version };
}
export function rememberWord(reply: ChatMessage, file: string) {
  if (!/\.docx$/iu.test(file) || !reply.artifacts?.includes(file)) return;
  try {
    reply.wordFiles = [
      ...(reply.wordFiles ?? []).filter((item) => item.file !== file),
      wordSource(file)
    ].slice(-12);
  } catch {
    // Ordinary attachment controls still work for files too large to pin.
  }
}

function counter(raw: string) {
  if (/^\d+$/u.test(raw)) return Number(raw);
  if (!/^(?:[一二三四五六七八九]|[一二三四五六七八九]?十[一二三四五六七八九]?)$/u.test(raw))
    throw Error('请用数字指定位置。');
  const value = (s: string) => '零一二三四五六七八九'.indexOf(s);
  const [tens, ones] = raw.split('十');
  return ones === undefined ? value(tens) : (tens ? value(tens) : 1) * 10 + (ones ? value(ones) : 0);
}

// Tokenize operands first: punctuation and verbs inside them are data, never commands.
function parse(prompt: string) {
  if (prompt.length > 8000 || /[\uE000\uE001]/u.test(prompt)) throw Error(hint);
  const values: string[] = [];
  const tokens = prompt
    .trim()
    .replace(/[。！!]+$/u, '')
    .replace(quoted, (_m: string, ...groups: unknown[]) => {
      const value = groups.slice(0, 5).find((x) => typeof x === 'string');
      if (typeof value !== 'string') throw Error(hint);
      values.push(value);
      return '\uE000' + (values.length - 1) + '\uE001';
    });
  const value = (token: string) => {
    const index = /^\uE000(\d+)\uE001$/u.exec(token)?.[1];
    if (!index || values[Number(index)] === undefined) throw Error(hint);
    return values[Number(index)];
  };
  const field = (token: string) => {
    if (token.startsWith('\uE000')) return value(token);
    if (
      !/^[\p{Script=Han}\d._%￥-]{1,36}$/u.test(token) ||
      /(?:并|然后|再把|以及|发送|发给|提交|覆盖|上传|不要|删除|保存|不变|另存|其他|保留|改为|改成)/u.test(
        token
      )
    )
      throw Error(hint);
    return token;
  };
  const named =
    /(?:另存为|保存为|命名为|副本名为)\s*(\uE000\d+\uE001|[^，,。；;、\n\r]{1,100}\.docx)$/iu.exec(tokens);
  const filename = named ? (named[1].startsWith('\uE000') ? value(named[1]) : named[1].trim()) : undefined;
  if (
    filename !== undefined &&
    (!/^[\p{L}\p{N}_()（） -]{1,80}\.docx$/iu.test(filename) ||
      filename.trim() !== filename ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)\./iu.test(filename))
  )
    throw Error('请只指定当前工作目录中的新 DOCX 文件名，不能覆盖原稿。');
  const text = (named ? tokens.slice(0, named.index) : tokens)
    .replace(/\s+/gu, '')
    .replace(/^(?:请|麻烦)?(?:你)?(?:帮我|替我|给我)?/u, '')
    .replace(/[,，；;。]?(?:并|再)?$/u, '')
    .replace(
      /[,，；;。]?(?:保持)?(?:其他|其它|其余|原有|原)(?:所有)?(?:内容|文字|格式|排版|样式|部分)(?:和格式|和排版|及格式|和样式|及排版)?(?:都)?(?:不变|不动|保持不变|保留)$/u,
      ''
    );
  const clauses = text.split(/[,，；;。]|(?:并且|然后|同时|并|再)(?=把|将)/u).filter(Boolean);
  if (!clauses.length || clauses.length > 20) throw Error(hint);
  const changes: WordChange[] = clauses.map((clause) => {
    const body = clause.replace(
      /^(?:并且|然后|同时|并|再)?(?:只)?(?:把|将)?(?:在)?(?:(?:刚才|刚刚|上一份|上一个|这份|这个|生成的|交付的|导出的|附件|上传的|原稿|文档|word|docx|文件|正文)(?:里|中)?的?)*(?:把|将)?/iu,
      ''
    );
    const halves = body.split(changeVerb);
    if (halves.length !== 2) throw Error(hint);
    const tableField =
      /^(?:表格?[里中]?)?(.{1,42}?)(?:这|那)?一?行(?:中|里)?的?(.{1,42}?)(?:[从由](.{1,42}))?$/u.exec(
        halves[0]
      );
    if (tableField) {
      const row = field(tableField[1]);
      const column = field(tableField[2].replace(/(?:这一列|(?<=\uE001)列)$/u, ''));
      const from = tableField[3] === undefined ? undefined : field(tableField[3]);
      const to = field(halves[1]);
      if (!row.trim() || !column.trim() || !to.trim() || from === to) throw Error(hint);
      return { from, to, scope: { kind: 'cell', row, column } };
    }
    const labeled = /^(.{1,42})从(.{1,42})$/u.exec(halves[0]);
    if (labeled) {
      const label = field(labeled[1]);
      if (!label.trim()) throw Error(hint);
      return { from: field(labeled[2]), to: field(halves[1]), scope: { kind: 'label', label } };
    }
    const to = value(halves[1]);
    const all = /(?:全部|所有|全文|每一处|全都|都)/u.test(halves[0]);
    const prefix = halves[0]
      .replace(/^(?:全文|所有|全部|每一处)(?:的)?/u, '')
      .replace(/(?:全部|全都|都)$/u, '');
    const simple = /^(?:第([一二三四五六七八九十\d]+)段(?:中|里)?的?)?(\uE000\d+\uE001)$/u.exec(prefix);
    if (!simple) throw Error(hint);
    const from = value(simple[2]);
    if (!from.trim() || !to.trim() || from === to) throw Error('请给出两段非空、不同的原文和替换文字。');
    if (simple[1]) return { from, to, all, scope: { kind: 'paragraph', number: counter(simple[1]) } };
    return { from, to, all };
  });
  return { changes, filename };
}

function lastWord(previous?: ChatMessage) {
  if (
    previous?.role !== 'assistant' ||
    previous.inherited ||
    previous.failed ||
    previous.runStatus !== 'completed'
  )
    return;
  const files = previous.artifacts?.filter((file) => /\.docx$/iu.test(file));
  if (files?.length !== 1) return;
  return previous.wordFiles?.find((item) => item.file === files[0]);
}

function choice(prompt: string) {
  return /^(?:只改|选|改)?第\s*([一二三四五六七八九十\d]+)\s*处[。！!]?$/u.exec(prompt.trim());
}
export function isWordRequest(prompt: string, attachments?: string[], previous?: ChatMessage) {
  if (
    !attachments?.length &&
    previous?.wordQuestion &&
    (choice(prompt) || /^(?:全部替换|取消修改)[。！!]?$/u.test(prompt.trim()))
  )
    return true;
  if (
    !(attachments?.length
      ? attachments.some((file) => /\.docx$/iu.test(file))
      : lastWord(previous) || previous?.wordQuestion)
  )
    return false;
  if (!changeVerb.test(prompt) || !/(?:[“"「‘『]|表格?.{1,40}行|从.{1,40}(?:改|换|调|更新))/u.test(prompt))
    return false;
  return (
    /^(?:请|麻烦|帮我|给我|替我|把|将|修改|调整|替换|更改|更新|只|在|Word|docx|附件|文档|正文|这份|刚才|再|[“"「‘『])/iu.test(
      prompt.trim()
    ) && !/^(?:请问|请教|请解释|请说明|请写|请生成|请根据|帮我写)/u.test(prompt.trim())
  );
}

export function wordRequest(
  prompt: string,
  attachments: string[] | undefined,
  previous: ChatMessage | undefined,
  messageId: string
): WordRequest | undefined {
  if (!isWordRequest(prompt, attachments, previous)) return;
  try {
    const question =
      !attachments?.length &&
      previous?.role === 'assistant' &&
      !previous.inherited &&
      !previous.failed &&
      previous.runStatus === 'answered'
        ? previous.wordQuestion
        : undefined;
    if (question) {
      const selected = choice(prompt);
      if (/^取消修改[。！!]?$/u.test(prompt.trim())) return { clarify: '已取消修改，没有保存副本。' };
      if (selected || /^全部替换[。！!]?$/u.test(prompt.trim())) {
        const occurrence = selected ? counter(selected[1]) : undefined;
        if (
          occurrence !== undefined &&
          (!Number.isSafeInteger(occurrence) || occurrence < 1 || occurrence > question.choices.length)
        )
          throw Error('选择的位置超出范围，请重新说明修改要求。');
        const changes = question.changes.map((item, i) =>
          i === question.index ? { ...item, occurrence, all: !occurrence } : item
        );
        return { source: question.source, changes, filename: question.filename };
      }
    }
    if (attachments?.length && attachments.length !== 1) throw Error('请一次只选择一份要修改的 Word 原稿。');
    const source = attachments?.length
      ? wordSource(attachments[0], messageId)
      : (question?.source ?? lastWord(previous));
    if (!source) throw Error('请重新添加需要修改的 Word 文档。');
    return { source, ...parse(prompt) };
  } catch (error) {
    return { clarify: error instanceof Error ? error.message : hint };
  }
}
