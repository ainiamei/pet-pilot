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
