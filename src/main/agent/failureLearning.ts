import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '../../shared/types';
import { inferTaskIntent, type TaskIntent } from './taskIntent';

const cases = [
  { tool: 'knowledge_base_search', reference: '请从知识库检索交接记录。', heldOut: '在本地知识库查找交接记录。',
    other: '请读取本地文件 handover.txt。' },
  { tool: 'personal_mail', reference: '请查询邮箱里有哪些未读邮件。', heldOut: '列出收件箱里的未读邮件。',
    other: '请从知识库搜索邮件归档规范。' },
  { tool: 'personal_agenda', reference: '请查看我的日历有哪些会议。', heldOut: '查找我这周日历的安排。',
    other: '请查询邮箱里的会议安排。' },
  { tool: 'read_file', reference: '请读取本地文件 handover.txt。', heldOut: '查看附件里的交接说明。',
    other: '请从知识库查找交接记录。' }
];

type Lesson = { messageId: string; scope: string; tool: string };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function matches(tool: string, intent: TaskIntent) {
  return intent.requiresRead && intent.sources.length === 1 && intent.sources[0].tools.includes(tool);
}

// Candidate dispatch is compared on a relevant repair and a different source in both splits.
export function evaluateFailureStrategy(tool: string): boolean {
  const example = cases.find((item) => item.tool === tool);
  if (!example) return false;
  const replay = (question: string) => matches(tool, inferTaskIntent(question));
  return replay(example.reference) && replay(example.heldOut) && !replay(example.other);
}

export class FailureLearning {
  private entries: Lesson[] = [];

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed.version === 1 && Array.isArray(parsed.entries)) {
        this.entries = parsed.entries.filter((item: Lesson) => item && typeof item.messageId === 'string' &&
          /^[a-f0-9]{64}$/.test(item.scope) && evaluateFailureStrategy(item.tool)).slice(0, 400);
      }
    } catch {}
  }

  permits(workspace: string, intent: TaskIntent, tool: string): boolean {
    const scope = hash(workspace);
    return matches(tool, intent) && this.entries.some((entry) => entry.scope === scope && entry.tool === tool);
  }

  observe(workspace: string, intent: TaskIntent, message: ChatMessage) {
    const tools = new Set(message.toolCalls?.filter(({ status, harnessFailure }) =>
      status === 'error' && harnessFailure === 'invalid_arguments').map(({ name }) => name));
    const entries = [...tools].filter((tool) => matches(tool, intent) && evaluateFailureStrategy(tool))
      .map((tool) => ({ messageId: message.id, scope: hash(workspace), tool }));
    if (!entries.length) return;
    this.entries = [...entries, ...this.entries.filter((entry) => entry.messageId !== message.id)].slice(0, 400);
    this.save();
  }

  revoke(messageId: string) {
    const entries = this.entries.filter((entry) => entry.messageId !== messageId);
    if (entries.length === this.entries.length) return;
    this.entries = entries;
    this.save();
  }

  private save() {
    const temporary = this.file + '.tmp';
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(temporary, JSON.stringify({ version: 1, entries: this.entries }), { mode: 0o600 });
      renameSync(temporary, this.file);
    } catch {
      console.warn('无法保存工具纠错经验。');
    } finally { rmSync(temporary, { force: true }); }
  }
}
