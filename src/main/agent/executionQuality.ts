import type { AgentSession, ChatMessage } from '../../shared/types';

interface Task { last: ChatMessage; assisted: boolean; wrong: boolean }

export function summarizeExecution(sessions: AgentSession[], since: number) {
  const tasks = new Map<string, Task>();
  for (const session of sessions) {
    let original: ChatMessage | undefined;
    for (const message of session.messages) {
      if (message.role === 'user') { original = message; continue; }
      if (!original || !message.runStatus || message.runStatus === 'running' || message.runStatus === 'answered' ||
          (original.executionMode !== 'computer_use' && !message.toolCalls?.length && !message.taskOriginId && message.runStatus !== 'awaiting_user')) continue;
      const key = session.id + '/' + (message.taskOriginId || original.id);
      const previous = tasks.get(key);
      tasks.set(key, {
        last: message,
        assisted: Boolean(previous?.assisted || message.assistedExecution || message.runStatus === 'awaiting_user'),
        wrong: Boolean(previous?.wrong || message.wrongAction)
      });
    }
  }
  const measured = [...tasks.values()].filter((task) => task.last.createdAt >= since);
  return {
    attempts: measured.length,
    autonomousCompleted: measured.filter((task) => task.last.runStatus === 'completed' && !task.assisted).length,
    assistedCompleted: measured.filter((task) => task.last.runStatus === 'completed' && task.assisted).length,
    awaitingUser: measured.filter((task) => task.last.runStatus === 'awaiting_user').length,
    incomplete: measured.filter((task) => !['completed', 'awaiting_user'].includes(task.last.runStatus!)).length,
    reportedWrongActions: measured.filter((task) => task.wrong).length
  };
}
