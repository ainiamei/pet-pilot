import type { ToolCallEntry } from '../../shared/types';

const read = new Set(['read_file']);
const replace = new Set(['read_file', 'edit_file']);

/** Reset only on a successful write. Looking at a file after a bad patch is
 * useful, but it cannot justify retrying that patch indefinitely. */
export function localEditRecovery(history: readonly ToolCallEntry[]) {
  let failures = 0;
  let rejectedPatch = false;
  let reread = false;
  for (const call of history) {
    if (call.name === 'read_file' && call.status === 'done') reread = true;
    if (call.name !== 'edit_file' && call.name !== 'apply_patch') continue;
    if (call.status === 'error') {
      reread = false;
      rejectedPatch ||= call.name === 'apply_patch';
      failures++;
    } else if (call.status === 'done' && call.args.dryRun !== true) {
      failures = 0;
      rejectedPatch = false;
    }
  }
  if (!failures) return;
  if (failures >= 3)
    return {
      stop: true,
      instruction: '连续三次修改都没有成功，已暂停重复尝试。请核对最新报错和源码后继续。'
    };
  if (!reread)
    return {
      tools: read,
      instruction:
        '上次修改未通过核对。先用 read_file 重新读取与最新报错相关的实际源码，再决定是否修改。不改测试或配置。'
    };
  if (rejectedPatch)
    return {
      tools: replace,
      instruction:
        '补丁未能应用。按最新报错使用 edit_file，把刚读到的一段唯一原文放入 target，修正后的文字放入 replacement。不要重复补丁，不改测试或配置。'
    };
}
