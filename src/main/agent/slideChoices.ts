import { createHash } from 'node:crypto';
import type { PresentationFile, PresentationQuestion } from '../../shared/presentation';
import type { ChatMessage } from '../../shared/types';
import { pageCount } from './presentationTurn';

const expired = '上次选择的原稿或指令已变化，请重新指定要修改的内容。';

export function slideBinding(prompt: string, source: PresentationFile) {
  const { file, attachmentId, version } = source;
  return createHash('sha256')
    .update(JSON.stringify([prompt, file, attachmentId, version.identity, version.digest]))
    .digest('hex');
}

export class SlideQuestion extends Error {
  constructor(
    message: string,
    readonly choices: string[]
  ) {
    super(
      message +
        ' 尚未写入任何修改。请回复“' +
        choices[0] +
        '”' +
        (choices.length > 1 ? '或指定其他候选项' : '') +
        '，也可以回复“取消修改”。'
    );
  }
}

/** Consume the actual user replies in order, checking each against the freshly inspected deck. */
export class SlideChoices {
  private index = 0;
  constructor(private readonly replies: readonly string[] = []) {}
  choose(message: string, choices: string[]) {
    if (this.index === this.replies.length) throw new SlideQuestion(message, choices);
    const index = choices.indexOf(this.replies[this.index++]);
    if (index < 0) throw Error(expired);
    return index;
  }
  verifyConsumed() {
    if (this.index !== this.replies.length) throw Error(expired);
  }
}

function answer(prompt: string) {
  const text = prompt
    .normalize('NFKC')
    .trim()
    .replace(/[。!]+$/u, '')
    .replace(/\s+/gu, '');
  const index =
    /^(?:选择?|用)?第?(\d{1,3}|[一二三四五六七八九两]|[一二三四五六七八九两]?十[一二三四五六七八九]?)(页|张表格?|个表格?)$/u.exec(
      text
    );
  if (index) return '第 ' + pageCount(index[1] + '页') + (index[2] === '页' ? ' 页' : ' 张表');
  if (/^确认修改[a-z]{1,2}\d{1,3}:[a-z]{1,2}\d{1,3}$/iu.test(text))
    return '确认修改 ' + text.slice(4).toUpperCase();
  if (/^(?:取消(?:修改)?|不改了)$/u.test(text)) return '取消修改';
  if (/^(?:好|好的|是|确定|确认|[a-z]{1,2}\d{1,3}(?::[a-z]{1,2}\d{1,3})?)$/iu.test(text)) return '';
  return;
}

function offered(message: ChatMessage, origin: PresentationQuestion) {
  const pending = message.presentationQuestion;
  return (
    message.role === 'assistant' &&
    !message.inherited &&
    pending?.requestId === origin.requestId &&
    pending.binding === origin.binding &&
    Array.isArray(pending.choices)
  );
}

/** Reconstruct from consecutive user turns. Never parse the assistant's prose as a command. */
export function slideAnswers(
  messages: ChatMessage[],
  prompt: string
):
  | { error: string; question?: PresentationQuestion }
  | { request: ChatMessage; start: number; binding: string; replies: string[] }
  | undefined {
  const last = messages.at(-1);
  const pending = last?.presentationQuestion;
  if (!last || !pending || !offered(last, pending)) return;
  const choice = answer(prompt);
  if (choice === undefined) return;
  if (choice === '取消修改') return { error: '已取消本次修改，原稿未变。' };
  const start = messages.findIndex((m) => m.id === pending.requestId);
  const request = messages[start];
  if (!request || request.role !== 'user' || request.inherited || messages.length - start > 64)
    return { error: expired };
  const replies: string[] = [];
  for (let i = start + 1; i < messages.length; i += 2) {
    const question = messages[i];
    if (!offered(question, pending)) return { error: expired };
    if (i === messages.length - 1) {
      if (!pending.choices.includes(choice))
        return { error: '请明确选择。' + last.content.replace(/^(?:请明确选择。)+/u, ''), question: pending };
      return { request, start, binding: pending.binding, replies: [...replies, choice] };
    }
    const response = messages[i + 1];
    if (response.role !== 'user' || response.inherited || response.attachments?.length)
      return { error: expired };
    const value = answer(response.originalPrompt ?? response.content);
    if (value === undefined || value === '取消修改') return { error: expired };
    if (question.presentationQuestion?.choices.includes(value)) replies.push(value);
  }
  return { error: expired };
}
