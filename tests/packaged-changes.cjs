const { randomUUID } = require('node:crypto');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

// Use two independent writers. Both operate on the same disposable real file.
// Only the application may perform the final restore.
async function verifyChanges({ workbench, begin, step, fixture, restart }) {
  const marker = randomUUID().slice(0, 8);
  const name = 'change-' + marker + '.txt';
  const file = path.join(workbench.workspace, name);
  const prefix = Array.from({ length: 300 }, (_, i) => '保持原样 ' + (i + 1) + '\n').join('');
  const oldLine = '原值 ' + marker;
  const newLine = '已核验 ' + marker;
  const before = prefix + oldLine + '\n';
  const after = prefix + newLine + '\n';
  const external = after + '我的后续修改\n';
  const bytesAre = async (text) => (await readFile(file)).equals(Buffer.from(text));
  await writeFile(file, before, { flag: 'wx' });
  await begin([
    step('read_file', { path: name, startLine: 295, endLine: 301 }),
    step('edit_file', { path: name, target: oldLine, replacement: newLine }),
    { text: '已修改最后一行。' }
  ]);
  const counts = fixture.counts();
  const reply = await sendFromComposer(
    workbench,
    '请将工作区文件 ' + name + ' 中的「' + oldLine + '」替换为「' + newLine + '」，保留其他行。',
    'safe_code'
  );
  if (reply.status !== 'completed' || !(await bytesAre(after))) throw new Error('change_edit_not_delivered');
  const literal = JSON.stringify;
  const wait = (expr, key) => poll(() => workbench.evaluate(expr), 10000, key);
  const root =
    '.chat-scroll [data-message-id="' +
    reply.replyId +
    '"] .turn-changes[data-turn-id="' +
    reply.replyId +
    '"]';
  const find = (selector) => 'document.querySelector(' + literal(root + ' ' + selector) + ')';
  const click = async (selector, key) =>
    wait(
      '(()=>{const button=' +
        find(selector) +
        ';if(!button || button.disabled || !button.getClientRects().length)return false;button.click();return true})()',
      key
    );
  const evidence = {
    boundToReply: await wait(
      find('.change-name') + '?.textContent.includes(' + literal(name) + ')',
      'change_reply_unbound'
    )
  };
  const id = await workbench.evaluate(find('.file-change') + '.dataset.diffId');
  const inspect = async () => {
    await click('.file-change-toggle', 'change_not_visible');
    return wait(
      '(()=>{const added=' +
        find('[data-kind=add]') +
        ', removed=' +
        find('[data-kind=remove]') +
        ';return ' +
        'added?.querySelector("code")?.textContent===' +
        literal(newLine) +
        ' && removed?.querySelector("code")?.textContent===' +
        literal(oldLine) +
        ' && added.children[1].textContent==="301" && removed.children[0].textContent==="301" && !!' +
        find('.change-revert') +
        '})()',
      'change_full_diff_missing'
    );
  };
  evidence.tailDiff = await inspect();
  await click('.change-revert', 'change_no_confirmation');
  await click('.change-cancel', 'change_no_cancel');
  evidence.cancelKeptEdit = await bytesAre(after);
  await click('.change-revert', 'change_confirmation_unavailable');
  await wait('!!' + find('.change-confirm'), 'change_missing_confirm');
  await writeFile(file, external);
  await click('.change-confirm', 'change_confirm_not_bound');
  await wait(
    find('.change-notice') + '?.textContent.includes("已变化") && !' + find('.change-revert'),
    'change_conflict_unreported'
  );
  evidence.conflictPreserved = await bytesAre(external);
  // Restore only this test's synthetic competing edit. File identity is unchanged.
  await writeFile(file, after);
  workbench = await restart();
  await workbench.call('openWorkbench', 'tasks');
  await wait(
    '(()=>{const b=document.querySelector(' +
      literal('.thread-item[data-session-id="' + reply.sessionId + '"] .thread-title') +
      ');if(!b)return false;b.click();return true})()',
    'change_thread_missing'
  );
  evidence.restartRestored =
    (await inspect()) && (await workbench.evaluate(find('.file-change') + '.dataset.diffId')) === id;
  await click('.change-revert', 'change_restart_undo_missing');
  await click('.change-confirm', 'change_restart_approval_missing');
  await wait(find('.file-change') + '?.dataset.reverted==="true"', 'change_undo_missing');
  evidence.restoredBytes = await bytesAre(before);
  await writeFile(file, external);
  const duplicate = await workbench.call('revertFileSnapshot', reply.sessionId, id);
  evidence.repeatBlocked = duplicate?.ok === false && (await bytesAre(external));
  evidence.fixtureOnly =
    fixture.counts().apiRequests === counts.apiRequests + 3 &&
    fixture.counts().apiFailures === counts.apiFailures &&
    fixture.counts().liveRequests === counts.liveRequests &&
    !reply.bundled &&
    reply.calls.filter((call) => call.name === 'edit_file' && call.status === 'done').length === 1;
  return { status: 'changes_verified', evidence };
}

module.exports = { verifyChanges };
