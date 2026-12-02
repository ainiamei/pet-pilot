import { randomUUID } from 'node:crypto';
import type { ChatMessage, RegressionCase } from '../../shared/types';

// Only fixed categories and fixture IDs leave the chat. In particular no
// prompts, provider metadata, parameters, paths, URLs, or screenshots travel.
export function recordRegression(message: ChatMessage): RegressionCase {
  if (!message.wrongAction || message.runStatus === 'running' || !message.toolCalls?.length) throw new Error('请先标记已结束任务的误操作。');
  const calls = message.toolCalls;
  const actions = new Set(calls.filter((call) => call.name === 'browser_control').map((call) => call.args?.action));
  const id = randomUUID();
  if (calls.some((call) => ['desktop_app_control', 'visual_screen_fallback', 'execute_gui_macro'].includes(call.name))) {
    return { id, family: 'desktop', check: calls.some((call) => call.args?.action === 'set_element_value') ? 'readback' : 'target', browserCases: [] };
  }
  if (actions.size) {
    if (actions.has('upload_files') || calls.some((call) => call.name === 'browser_control' &&
      (call.args?.pressEnter === true || ['submit', 'send', 'upload'].includes(String(call.args?.intent))))) {
      return { id, family: 'browser', check: 'submission', browserCases: [4] };
    }
    if (actions.has('wait_for_download') || actions.has('list_downloads') || calls.some((call) => call.name === 'table_aggregate')) {
      return { id, family: 'browser', check: 'artifact', browserCases: [6] };
    }
    return { id, family: 'browser', check: 'target', browserCases: actions.has('select_ref') ? [3] : actions.has('fill_ref') ? [2] : [1, 5] };
  }
  if (calls.some((call) => call.name === 'office_file' || call.name === 'export_office_document')) {
    return { id, family: 'office', check: 'artifact', browserCases: [] };
  }
  return { id, family: 'task', check: message.taskOriginId ? 'resume' : 'readback', browserCases: [] };
}
