import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, linkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentSession, ChatMessage, TaskCheckpoint, ToolCallEntry } from '../../shared/types';
import type { PresentationFile } from '../../shared/presentation';
import { presentationSnapshot } from '../office/presentationFiles';
import { assertTaskPath } from './taskPath';

// Only a positive, standalone output clause in the instruction may request
// a companion. Never interpret a line of a pasted document as a command.
export function companionPrompt(prompt: string, implicitDeck = false) {
  if (prompt.length > 120000) return;
  const head = prompt.split(/\r?\n/u, 1)[0];
  // A standalone privacy constraint applies to reading the source. Keep it
  // verbatim in the returned prompt and leave output negations intact.
  const directions = head.replace(
    /(?:^|[，,。；;！!])\s*(?:请)?(?:不要|不用|禁止|无需|不需要)(?:联网|上传|调用模型|使用云端|外传)\s*(?=$|[，,。；;！!])/gu,
    ' '
  );
  if (
    head.length > 1800 ||
    (!implicitDeck && !/(?:pptx?|幻灯片|演示文稿|powerpoint)/iu.test(head)) ||
    (head.match(/pdf/giu)?.length ?? 0) !== 1 ||
    /(?:不要|别再|不用|无需|禁止|不需要|如果|或者|还是|能否|可否|是否|[?？\t|]|[“「《][^”」》]*pdf)/iu.test(
      directions
    )
  )
    return;
  const clause =
    /(?:^|[，,。；;！!]\s*|(?=同时|并且|并再|并导|并转|再导))(?:(?:同时|另外|并且|并|还要|再|也|请|顺便)\s*){0,3}(?:导出|转为|转成|输出|生成|附上|附带|提供|给我|交付|保存为|另存为|转|也要|还要)(?:成|为|一份|一个|一版|个|\s){0,7}PDF(?:\s*(?:版(?:本)?|文件|副本))?\s*(?=$|[，,。；;！!])/iu;
  const formats =
    /(?<=(?:pptx?|powerpoint|演示文稿|幻灯片))\s*(?:和|与|及|、|\+)\s*PDF(?:\s*(?:(?:两|2)(?:种|个|套|份))?(?:格式|版本|文件))?\s*(?=$|[，,。；;！!])/iu;
  const match = clause.exec(head) ?? formats.exec(head);
  if (!match) return;
  const prefix = head.slice(0, match.index);
  if (!implicitDeck && !/(?:pptx?|幻灯片|演示文稿|powerpoint)/iu.test(prefix)) return;
  // An edit without an explicit second delivery ("换成折线图，另存为 PDF")
  // may request PDF alone. Leave that to the ordinary conversion workflow.
  if (implicitDeck && prefix && !/(?:同时|另外|顺便|还要|并|再|也|附|及|和|与|、|\+)/u.test(match[0])) return;
  // A literal edit target or a quoted heading can contain the same phrase.
  if (/["“”「」《》]/u.test(prefix.replace(/"[^"]*"|“[^”]*”|「[^」]*」|《[^》]*》/gu, ''))) return;
  const rest = head.slice(match.index + match[0].length);
  if (!prefix && /[^，,。；;！!\s]/u.test(rest)) return;
  const instruction = prefix ? prefix.trimEnd() + rest : '';
  return instruction + prompt.slice(head.length);
}

export function requestsSlidePdf(prompt: string) {
  if (prompt.length > 140 || /[\r\n]/u.test(prompt)) return false;
  const text = prompt.replace(/\s+/gu, '');
  const command =
    /(?:导出|另存|转换|输出|保存|转|补|给我)(?:为|成)?(?:一份|一个|一版|个)?PDF(?:版本?|文件|副本)?[。！!]?$/iu.exec(
      text
    );
  if (!command) return false;
  const subject = text
    .slice(0, command.index)
    .replace(/^(?:请|麻烦|帮我|给我|再|也|另外|顺便|把|将|只需|只|同时|继续|重新){1,6}/u, '')
    .replace(/(?:也|再|另外|顺便|给我|帮我|请|重新|同时|继续){1,4}$/u, '');
  return /^(?:刚才|刚刚|上面|之前|上次|上一轮)?(?:生成|做|交付|制作|修改)?的?(?:这|那|上)?(?:一?份|个|版)?的?(?:pptx?|幻灯片|演示文稿|powerpoint)?$/iu.test(
    subject
  );
}

export function singleDeck(message: ChatMessage) {
  if (message.role !== 'assistant' || message.inherited || message.presentationFiles?.length !== 1) return;
  const [deck] = message.presentationFiles;
  const files = message.artifacts;
  if (!files?.includes(deck.file)) return;
  if (
    files.length === 1 ||
    (files.length === 2 &&
      message.slidePdf?.sourceId === message.id &&
      message.slidePdf.digest === deck.version.digest &&
      files.includes(message.slidePdf.file))
  )
    return deck;
}

/** PDF-only turns can keep a deck selected, but may never bridge unrelated work. */
export function pdfFor(message: ChatMessage, origin: ChatMessage) {
  const link = message.slidePdf;
  return (
    !!link &&
    !message.inherited &&
    message.role === 'assistant' &&
    message.runStatus === 'completed' &&
    message.artifacts?.length === 1 &&
    message.artifacts[0] === link.file &&
    link.sourceId === origin.id &&
    singleDeck(origin)?.version.digest === link.digest
  );
}

/** Only pinned table answers and PDF exports keep a delivery selected. */
export function latestDeck(messages: readonly ChatMessage[]) {
  let index = messages.length - 1;
  let origin: ChatMessage | undefined;
  while (index >= 0) {
    const message = messages[index];
    const source = singleDeck(message);
    if (source && (message.runStatus === 'completed' || message.runStatus === 'partially_completed'))
      return !origin || origin === message ? { source, sourceId: message.id } : undefined;
    const user = messages[index - 1];
    if (
      index < 2 ||
      message.role !== 'assistant' ||
      message.inherited ||
      user?.role !== 'user' ||
      user.inherited ||
      user.attachments?.length
    )
      return;
    const evidence = message.chartEvidence;
    const id = message.slidePdf?.sourceId ?? evidence?.messageId;
    if (!id) return;
    origin ??= messages.find((m) => m.id === id);
    if (!origin || origin.id !== id) return;
    if (message.slidePdf) {
      if (!pdfFor(message, origin) || (!requestsSlidePdf(user.content) && !user.inputContext?.generated))
        return;
    } else if (
      (message.runStatus !== 'answered' &&
        !(message.runStatus === 'needs_verification' && evidence?.table?.blocked)) ||
      !evidence?.table ||
      evidence.attachment ||
      message.artifacts?.length ||
      message.toolCalls?.length ||
      message.attachments?.length ||
      !evidence.digest ||
      evidence.digest !== singleDeck(origin)?.version.digest
    )
      return;
    index -= 2;
  }
}

function instructionDigest(prompt: string) {
  return createHash('sha256').update(prompt).digest('hex');
}

export class PresentationPdf {
  private inspectId?: string;
  private auditId?: string;
  output?: string;
  pages?: number;

  constructor(
    private readonly session: AgentSession,
    readonly source: PresentationFile,
    readonly sourceId: string,
    private readonly reserved?: string
  ) {}

  static resume(
    session: AgentSession,
    saved: NonNullable<TaskCheckpoint['pendingSlidePdf']>,
    prompt: string
  ) {
    const message = session.messages.find((item) => item.id === saved.sourceId);
    const source = message && singleDeck(message);
    if (
      !source ||
      !saved.digest ||
      saved.digest !== source.version.digest ||
      saved.instruction !== instructionDigest(prompt)
    )
      throw Error('原稿或任务已变化，请重新确认要导出的 PPT。');
    presentationSnapshot(session, source);
    if (saved.output && lstatSync(saved.output, { throwIfNoEntry: false }))
      throw Error('原 PDF 位置已有文件，请先核对交付结果。');
    return new PresentationPdf(session, source, saved.sourceId, saved.output);
  }

  pending(prompt: string) {
    const digest = this.source.version.digest;
    if (!digest) throw Error('请先确认要导出的 PPT 版本。');
    return {
      sourceId: this.sourceId,
      digest,
      instruction: instructionDigest(prompt),
      output: this.output ?? this.reserved
    };
  }

  next(calls: readonly ToolCallEntry[]) {
    if (this.auditId) return;
    const id = randomUUID();
    let action = 'inspect';
    if (this.inspectId) {
      const previous = calls.at(-1);
      if (previous?.id !== this.inspectId || previous.status !== 'done') return;
      action = 'audit';
      this.auditId = id;
      const stem = this.source.file.slice(0, -5);
      for (let i = 1; i <= 1000; i++) {
        const file = stem + (i === 1 ? '' : '-' + i) + '.pdf';
        if (this.reserved && this.reserved !== file) continue;
        if (!lstatSync(file, { throwIfNoEntry: false })) {
          this.output = file;
          break;
        }
      }
      if (!this.output) return;
    } else this.inspectId = id;
    return {
      id,
      name: 'office_file',
      argumentsJson: JSON.stringify({ action, path: this.source.file, outputPath: this.output })
    };
  }

  snapshot(input: string) {
    if (input !== this.source.file) throw Error('需要重新确认 PDF 的来源。');
    return presentationSnapshot(this.session, this.source);
  }

  async publish(
    input: string,
    output: string | undefined,
    guard: ((file: string) => void) | undefined,
    signal?: AbortSignal
  ) {
    if (!output || output !== this.output || !this.auditId || this.pages) throw Error('PDF 输出位置已变化。');
    const { printSlidePdf } = await import('../office/slidePdf');
    const { pages, pdf } = await printSlidePdf(input, this.snapshot(input), signal);
    signal?.throwIfAborted();
    guard?.(output);
    assertTaskPath(this.session.workspaceDir, output);
    this.snapshot(input);
    const stage = path.join(path.dirname(output), '.intovo-' + randomUUID() + '.tmp');
    writeFileSync(stage, pdf, { flag: 'wx', mode: 0o600 });
    try {
      linkSync(stage, output);
    } finally {
      unlinkSync(stage);
    }
    this.pages = pages;
    return { filePath: output, rendered: true, renderedPages: pages, issues: [] };
  }

  verify(message: ChatMessage, passed: boolean) {
    const file = this.output;
    if (file && this.pages && passed && this.source.version.digest && message.artifacts?.includes(file)) {
      try {
        this.snapshot(this.source.file);
        message.slidePdf = { sourceId: this.sourceId, digest: this.source.version.digest, file };
        return true;
      } catch {
        // A late edit invalidates the pairing even when the PDF itself exists.
      }
    }
    return false;
  }
}
