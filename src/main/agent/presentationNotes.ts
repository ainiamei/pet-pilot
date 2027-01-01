import type { ChatMessage } from '../../shared/types';
import type { DocumentSource } from './presentationSources';
import type { TaskInput } from './durableTasks';

const referent =
  /(?:以下|下方|下面|接下来)(?:的|这份|这(?:一)?段)?\s*(会议纪要|会议记录|纪要|笔记|记录|内容|资料|材料|素材|文本|文字|原文|要点|文案)|这段(文字|内容|材料|原文)|\b(?:the )?following (?:notes|text|material|minutes)\b/iu;
const marker =
  /(?:会议纪要|会议记录|纪要|笔记|记录|内容|资料|材料|素材|文本|文字|原文|要点|文案|notes|minutes)(?:如下)?\s*[:：]$/iu;
const format = /pptx?|power\s*point|演示文稿|幻灯片|演示稿|slide\s*deck|presentation|slides\b/iu;
const create =
  /写|做|制作|生成|新建|创建|准备|输出|导出|设计|编制|整理成|汇总成|转成|转为|提炼成|\b(?:create|prepare|build|make|draft|write|generate|produce|convert)\b/iu;

/** Only an explicit source boundary after a creation request starts a literal block.
 * Keep offsets in the unmodified message, including blank lines and CRLF. */
export function presentationNotes(prompt: string) {
  const first = prompt.indexOf('\n');
  if (first < 1 || first > 1800 || prompt.length > 120000) return;
  const command = prompt.slice(0, first).trim();
  if (command.startsWith('/') || command.includes('@') || !format.test(command) || !create.test(command))
    return;
  const body = prompt.slice(first + 1);
  const next = /^(?:[ \t]*\r?\n)*[ \t]*([^\r\n]{1,24})\r?\n/u.exec(body);
  const delimiter = next && next[1].trim().match(marker)?.[0] === next[1].trim() ? next[0] : '';
  const reference = referent.exec(command);
  if (!reference && !delimiter && !marker.test(command)) return;
  const text = body.slice(delimiter.length);
  if (!text.trim()) return;
  // A clipboard table belongs to the chart reader, including its cell checks.
  const rows = text.trim().split(/\r?\n/u);
  if (
    rows.length >= 2 &&
    (rows.every((line) => line.includes('\t')) || rows.every((line) => /^\s*\|.*\|\s*$/u.test(line)))
  )
    return;
  const title = reference?.[1] ?? delimiter.trim().replace(/(?:如下)?\s*[:：]$/u, '');
  return {
    command,
    instruction: command.replace(referent, '资料').replace(marker, '资料'),
    document: {
      kind: 'text' as const,
      name: '本次消息',
      body: text,
      lineOffset: 1 + (delimiter.match(/\n/g)?.length ?? 0),
      fallbackTitle: /^(?:会议纪要|会议记录|笔记|纪要|要点)$/u.test(title) ? title : '要点汇报'
    }
  };
}

const answerReference =
  /(?:你(?:在)?|助手)?(?:上一条|上条|上一个|上面|以上|刚才|刚刚)(?:你|助手)?(?:给我|给出|给|写|整理|生成)?(?:的|那段|这段|这份|那份)?(?:回复|回答|答复|总结|纪要|内容|文字|方案|要点|(?:PPT|幻灯片)?(?:大纲|提纲))(?:中的内容|的内容)?|(?:你的|这条|这个)(?:回复|回答|答复)|\b(?:(?:your|the)\s+)?(?:previous|last|above)\s+(?:answer|response|reply)\b/iu;

function usableAnswer(message?: ChatMessage) {
  return (
    message?.role === 'assistant' &&
    !!message.id &&
    !message.inherited &&
    (message.runStatus === 'answered' || message.runStatus === 'completed') &&
    !message.failed &&
    !message.wrongAction &&
    !message.interruptedOnShutdown &&
    !message.presentationTopicFor &&
    !message.presentationQuestion &&
    !message.chartCorrectionFor &&
    !message.artifacts?.length &&
    !message.attachments?.length &&
    !message.quickActions?.length &&
    !message.toolCalls?.some((call) => call.status !== 'done') &&
    !message.requirements?.some((check) => !check.passed) &&
    message.lookupCheck !== 'ambiguous' &&
    message.content.length <= 120000 &&
    !!message.content.trim()
  );
}

/** Resolve a single, explicit answer reference. Never search backwards for a
 * convenient match or put hidden reasoning and tool results into the deck. */
export function previousPresentationNotes(
  prompt: string,
  previous?: ChatMessage,
  current: () => ChatMessage | undefined = () => previous
) {
  if (prompt.length > 1800 || !format.test(prompt) || /[\r\n]/u.test(prompt)) return;
  // “转成 PPT” points to an existing answer. A bare “做个 PPT” still
  // asks the user for a topic rather than selecting an unrelated answer.
  const conversion =
    /^(?:请你?|麻烦你?)?(?:帮我|给我)?(?:直接)?(?:把它|将它)?(?:转成|转换成|整理成|做成|导出为|导出成)\s*((?:一[个份套])?(?:[一二两三四五六七八九十\d]{1,3}\s*页的?)?\s*(?:可编辑的?)?\s*(?:pptx?|powerpoint|幻灯片|演示文稿)(?:文件)?)(?:吧|谢谢)?[。！!]?$/iu.exec(
      prompt.trim()
    );
  const target = conversion ? '把上一条回复制作成' + conversion[1] : prompt;
  const match = answerReference.exec(target);
  if (!match) return;
  const prefix = target.slice(0, match.index);
  const suffix = target.slice(match.index + match[0].length);
  if (
    /[「“《"][^」”》"]*$/u.test(prefix) ||
    answerReference.test(suffix) ||
    /^(?:中|里|中的|里的)?的?(?:表格?|数据表|图表|附件|文件)/u.test(suffix)
  )
    return;
  const instruction = (prefix + '资料' + suffix).replace(/\bturn\s+资料\s+into\b/iu, '制作资料');
  if (!create.test(instruction)) return;
  const id = previous?.id;
  const body = previous?.content ?? '';
  const eligible = usableAnswer(previous);
  const document: DocumentSource = {
    name: '上一条回复',
    fromAnswer: true,
    kind: 'text',
    body,
    fallbackTitle: '内容提要',
    verify() {
      if (!eligible) throw Error('找不到可以直接排版的完整上一条回复。请把要制作的正文粘贴在指令下方。');
      const live = current();
      if (!live || live.id !== id || live.content !== body || !usableAnswer(live))
        throw Error('上一条回复已变化，未写入演示文稿。请核对原文后重新制作。');
      if (/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*\|[ \t]*:?-{2,}:?|^[ \t]*(?:\x60{3}|~~~)/mu.test(body))
        throw Error('上一条回复包含表格或代码块。请指定要绘制的表格，或粘贴需要排版的文字。');
    }
  };
  return { command: prompt, instruction, document, implicit: Boolean(conversion) };
}

type Turn = Pick<TaskInput, 'prompt'> &
  Partial<
    Pick<
      TaskInput,
      | 'mode'
      | 'attachments'
      | 'mentionPin'
      | 'sourceQuotes'
      | 'skillId'
      | 'sourceContext'
      | 'imChoice'
      | 'research'
    >
  >;

/** The queue and the runner must agree before resolving file references. */
export function notesForTurn(input: Turn) {
  if (
    (input.mode && input.mode !== 'auto' && input.mode !== 'computer_use') ||
    input.attachments?.length ||
    input.mentionPin ||
    input.sourceQuotes?.length ||
    input.skillId ||
    input.sourceContext ||
    input.imChoice ||
    input.research
  )
    return;
  const notes = presentationNotes(input.prompt);
  // Advice, outline-only and negative requests stay on the conversational path.
  if (
    notes &&
    !/(?:如何|怎么|是否|能不能|可以吗|不要(?!联网|上传|漏掉|遗漏|删减|省略|用模型)|不用(?!联网|模型)|先别|只(?:需|要|写|给).{0,10}(?:文案|标题|大纲|提纲)|[?？]|\b(?:how to|do not|don't|outline only)\b)/iu.test(
      notes.command
    )
  )
    return notes;
}
