const { randomUUID } = require('node:crypto');
const { appendFile, readFile, stat, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

const literal = JSON.stringify;

async function verifyChangeBlocks({ workbench, begin, step, fixture, restart }) {
  const marker = randomUUID().slice(0, 8);
  const name = 'blocks-' + marker + '.txt';
  const file = path.join(workbench.workspace, name);
  const bytesAre = async (text) => (await readFile(file)).equals(Buffer.from(text));
  const version = async () => {
    const info = await stat(file, { bigint: true });
    return [info.dev, info.ino, info.mtimeNs, info.ctimeNs].join('/');
  };
  const positions = [5, 17, 29];
  const original = Array.from({ length: 36 }, (_, index) => '保留行 ' + (index + 1));
  for (const index of positions) original[index] = '待确认 ' + index + ' ' + marker;
  const updated = original.map((line) => line.replace('待确认', '已确认'));
  const partial = [...updated];
  partial[positions[1]] = original[positions[1]];
  const text = (lines) => lines.join('\n') + '\n';
  const external = '独立保存的用户批注 ' + randomUUID() + '\n';
  await writeFile(file, text(original), { flag: 'wx' });
  const patch = [
    '*** Begin Patch',
    '*** Update File: ' + name,
    ...positions.flatMap((i) => ['@@', '-' + original[i], '+' + updated[i]]),
    '*** End Patch'
  ].join('\n');
  await begin([
    step('read_file', { path: name }),
    step('apply_patch', { patch }),
    { text: '已核对三处标记。' }
  ]);
  const counts = fixture.counts();
  const reply = await sendFromComposer(
    workbench,
    '请用补丁将工作区文件 ' + name + ' 中的三处待确认改为已确认，保留其余内容。',
    'safe_code'
  );
  if (reply.status !== 'completed' || !(await bytesAre(text(updated)))) {
    throw new Error('blocks_initial_patch_missing');
  }

  // Scope every control to the original reply. The inspector may contain a
  // second copy of the same change, even after relaunch.
  const root =
    '.chat-scroll [data-message-id="' +
    reply.replyId +
    '"] .turn-changes[data-turn-id="' +
    reply.replyId +
    '"]';
  const find = (selector) => 'document.querySelector(' + literal(root + ' ' + selector) + ')';
  const wait = (script, code) => poll(() => workbench.evaluate(script), 10000, code);
  const click = (selector, code) =>
    wait(
      `(() => {
      const button = ${find(selector)};
      if (!button?.checkVisibility() || button.disabled) return false;
      button.click();
      return true;
    })()`,
      code
    );
  const open = () => click('.file-change-toggle[aria-expanded="false"]', 'blocks_panel_missing');
  const inspect = (isPartial, code) =>
    wait(
      `(() => {
      const row = ${find('.file-change')};
      const toggle = row?.querySelector('.file-change-toggle');
      if (!toggle?.textContent.includes(${literal(name)}) ||
          (row.dataset.partial === 'true') !== ${isPartial} ||
          toggle.textContent.includes('部分撤销') !== ${isPartial}) return false;
      const blocks = [...row.querySelectorAll('.change-block')];
      const states = blocks.map(b => b.dataset.state).join(',');
      if (states !== ${literal(isPartial ? 'active,reverted,active' : 'active,active,active')}) return false;
      return {id: row.dataset.diffId, ids: blocks.map(b => b.dataset.blockId)};
    })()`,
      code
    );
  await open();
  const { id, ids } = await inspect(false, 'blocks_not_shown');
  if (!id || ids.some((value) => !value) || new Set(ids).size !== 3) throw new Error('blocks_not_distinct');
  const savedSelection = (isPartial) =>
    workbench.evaluate(
      `window.pilotAPI.getInitState().then(({ sessions }) => {
      const session = sessions.find(item => item.id === ${literal(reply.sessionId)});
      const edits = session?.fileDiffs.filter(change => change.messageId === ${literal(reply.replyId)});
      if (edits?.length !== 1 || edits[0].id !== ${literal(id)} || edits[0].reverted) return false;
      const blocks = edits[0].revertedBlocks ?? [];
      return ${isPartial} ? blocks.length === 1 && blocks[0] === ${literal(ids[1])} : !blocks.length;
    })`
    );
  const prepare = async (direction) => {
    await wait(
      `(() => {
      const blocks = ${find('.file-change')}?.querySelectorAll('.change-block');
      const box = blocks?.[1]?.querySelector('input[type=checkbox]');
      if (!box?.checkVisibility() || box.disabled || blocks[1].dataset.blockId !== ${literal(ids[1])}) return false;
      if (!box.checked) box.click();
      return true;
    })()`,
      'blocks_select_missing'
    );
    await click('.change-' + direction + '-selected', 'blocks_action_missing');
    await wait('document.activeElement === ' + find('.change-cancel'), 'blocks_confirmation_not_focused');
  };
  const confirm = () => click('.change-confirm', 'blocks_confirm_missing');
  const sameBlocks = (record) => record.id === id && record.ids.every((value, i) => value === ids[i]);
  const evidence = { boundToReply: await savedSelection(false) };

  const initialVersion = await version();
  await prepare('undo');
  for (const type of ['rawKeyDown', 'keyUp']) {
    await workbench.input('dispatchKeyEvent', {
      type,
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27
    });
  }
  await wait('!' + find('.change-confirm'), 'blocks_cancel_failed');
  evidence.cancelKeptEdit =
    (await version()) === initialVersion && (await bytesAre(text(updated))) && (await savedSelection(false));

  await prepare('undo');
  // The external writer only appends this line. No test code rewrites the file
  // after this point, including across the application restart.
  await appendFile(file, external);
  const userVersion = await version();
  await confirm();
  await wait(
    `!${find('.change-confirm')} && /变化|刷新|变更|改变/.test(${find('.change-notice')}?.textContent)`,
    'blocks_stale_not_reported'
  );
  evidence.staleRejected =
    (await version()) === userVersion &&
    (await bytesAre(text(updated) + external)) &&
    (await savedSelection(false));

  await click('.change-refresh', 'blocks_refresh_missing');
  await prepare('undo');
  await confirm();
  evidence.selectiveUndo =
    sameBlocks(await inspect(true, 'blocks_partial_not_visible')) &&
    (await savedSelection(true)) &&
    (await bytesAre(text(partial) + external));

  const partialVersion = await version();
  workbench = await restart();
  await workbench.call('openWorkbench', 'tasks', reply.sessionId);
  await open();
  evidence.restartBound =
    sameBlocks(await inspect(true, 'blocks_partial_not_restored')) &&
    (await version()) === partialVersion &&
    (await savedSelection(true)) &&
    (await bytesAre(text(partial) + external));

  await prepare('redo');
  await confirm();
  evidence.selectiveRedo =
    sameBlocks(await inspect(false, 'blocks_redo_not_visible')) &&
    (await savedSelection(false)) &&
    (await bytesAre(text(updated) + external));
  const after = fixture.counts();
  evidence.fixtureOnly =
    !reply.bundled &&
    reply.calls.filter((call) => call.name === 'apply_patch' && call.status === 'done').length === 1 &&
    after.apiRequests === counts.apiRequests + 3 &&
    after.apiFailures === counts.apiFailures &&
    after.liveRequests === counts.liveRequests;
  return { status: 'change_blocks_verified', evidence };
}

module.exports = { verifyChangeBlocks };
