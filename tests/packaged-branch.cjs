const { randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { sendFromComposer } = require('./packaged-first-turn.cjs');
const { poll } = require('./packaged-workbench.cjs');

const editor = "document.querySelector('.composer-textarea')";
const active = "document.querySelector('.thread-item.active')?.dataset.sessionId";
const literal = JSON.stringify;

async function key(workbench, code, windowsVirtualKeyCode) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await workbench.input('dispatchKeyEvent', { type, key: code, code, windowsVirtualKeyCode });
  }
}

// Exercise the workbench's own branch action and encrypted draft restore. Inspect
// the model request as well as the transcript: either could leak the replaced turn.
async function verifyBranch({ workbench, fixture, restart, begin }) {
  const marker = randomUUID().slice(0, 12);
  const question = '书架 ' + marker + ' 在哪里？';
  const answer = '书架在图书馆南厅 ' + marker + '。';
  const original = '书架的高度 ' + marker + ' 是多少？';
  const originalAnswer = '书架高一百厘米 ' + marker + '。';
  const unsent = '原会话未发送的草稿 ' + marker;
  const replacement = '书架的宽度 ' + marker + ' 是多少？';
  const replacementAnswer = '书架宽六十厘米 ' + marker + '。';
  let contextIsolated = false;
  await begin([
    { text: answer },
    { text: originalAnswer },
    {
      text: replacementAnswer,
      inspectMessages(messages) {
        const chat = messages.filter((m) => m.role !== 'system');
        const payload = JSON.stringify(messages);
        contextIsolated =
          chat.length === 3 &&
          chat[0].role === 'user' &&
          chat[0].content === question &&
          chat[1].role === 'assistant' &&
          chat[1].content === answer &&
          chat[2].role === 'user' &&
          chat[2].content === replacement &&
          ![original, originalAnswer, unsent].some((text) => payload.includes(text));
      }
    }
  ]);
  const before = fixture.counts();
  const wait = (script, code) => poll(() => workbench.evaluate(script), 10000, code);
  const ready = (id, text) => `(${active} === ${literal(id)} && ${editor}?.value === ${literal(text)} &&
    !${editor}.disabled && !${editor}.readOnly &&
    document.querySelector('select[aria-label="回复模式"]')?.value === 'chat')`;
  const type = async (id, previous, text) => {
    await wait(ready(id, previous), 'branch_incorrect_composer');
    await workbench.evaluate(`${editor}.focus(); ${editor}.select()`);
    await workbench.input('insertText', { text });
    await wait(ready(id, text) + ' && document.activeElement === ' + editor, 'branch_input_failed');
  };
  const click = (selector, code) =>
    wait(
      `(() => {
    const control=document.querySelector(${literal(selector)});
    if (!control || control.disabled || !control.getClientRects().length) return false;
    control.click();
    return true;
  })()`,
      code
    );
  const first = await sendFromComposer(workbench, question);
  const parent = first.sessionId;
  if (first.status !== 'answered' || first.content !== answer)
    throw new Error('branch_initial_reply_missing');
  await type(parent, '', original);
  await key(workbench, 'Enter', 13);
  const second = await workbench.awaitTurn(parent, { after: first.replyId, timeoutMs: 30000 });
  if (second.status !== 'answered' || second.content !== originalAnswer)
    throw new Error('branch_second_reply_missing');
  const anchor = await wait(
    `window.pilotAPI.getInitState().then(({sessions})=>{
    const messages=sessions.find(s=>s.id===${literal(parent)})?.messages;
    return messages?.length===4 && messages[2].role==='user' &&
      messages[2].content===${literal(original)} && messages[2].id;
  })`,
    'branch_prompt_missing'
  );
  await type(parent, '', unsent);
  await click(
    '[data-message-id="' + anchor + '"] button[aria-label="编辑提问并新建分支"]',
    'branch_edit_unavailable'
  );

  const branch = await wait(
    `window.pilotAPI.getInitState().then(({sessions})=>{
    const matches=sessions.filter(s=>s.forkedFrom?.sessionId===${literal(parent)});
    if(matches.length !== 1) return false;
    const child=matches[0];
    return child.id!==${literal(parent)} && child.forkedFrom.kind==='edit' &&
      child.forkedFrom.messageId===${literal(anchor)} && child.id;
  })`,
    'branch_wrong_origin'
  );
  const prefix = `(async()=>{
    const {sessions}=await window.pilotAPI.getInitState();
    const child=sessions.find(s=>s.id===${literal(branch)});
    const source=sessions.find(s=>s.id===${literal(parent)});
    if(!child || child.checkpoint || child.messages.length!==2 || source?.messages.length!==4) return false;
    return child.messages.every((m,i)=>m.inherited===true && m.id!==source.messages[i].id &&
      !m.executionId && m.role===source.messages[i].role && m.content===source.messages[i].content) &&
      !(await window.pilotAPI.backgroundTasks()).some(t=>t.sessionId===child.id);
  })()`;
  const bothDrafts = (text) => `window.pilotAPI.loadWorkbenchDrafts().then(({ok,persistent,archive})=>
    ok && persistent && archive?.activeId===${literal(branch)} &&
    archive.drafts[${literal(branch)}]?.prompt===${literal(text)} &&
    archive.drafts[${literal(parent)}]?.prompt===${literal(unsent)})`;
  const evidence = {
    prefixOnly: await wait(prefix, 'branch_wrong_history'),
    editablePrompt: await wait(ready(branch, original), 'branch_prompt_not_editable'),
    draftsIsolated: await wait(bothDrafts(original), 'branch_drafts_mixed')
  };

  // loadWorkbenchDrafts flushes the writer. After typing, wait for the app's
  // own autosave instead of accidentally forcing persistence via that API.
  const file = path.resolve(workbench.workspace, '..', 'profile', 'petpilot-data', 'workbench-drafts.json');
  const previous = await readFile(file);
  await type(branch, original, replacement);
  await poll(async () => !(await readFile(file)).equals(previous), 10000, 'branch_autosave_missing');
  workbench = await restart();
  await workbench.call('openWorkbench', 'tasks');
  await wait(ready(branch, replacement), 'branch_wrong_restored_composer');
  evidence.restartRestored = await wait(bothDrafts(replacement), 'branch_draft_lost');
  evidence.noAutoSubmit =
    (await wait(prefix, 'branch_extra_activity')) && fixture.counts().apiRequests === before.apiRequests + 2;
  if (!evidence.noAutoSubmit) throw new Error('branch_unexpected_request');

  // Never pass the branch ID into a send API. The focused editor must route
  // one explicit Enter to the restored child and leave the parent untouched.
  await workbench.evaluate(editor + '.focus()');
  await key(workbench, 'Enter', 13);
  const executionId = await wait(
    `window.pilotAPI.getInitState().then(({sessions})=>{
    const msg=sessions.find(s=>s.id===${literal(branch)})?.messages[2];
    return msg?.role==='user' && msg.content===${literal(replacement)} && msg.executionId;
  })`,
    'branch_submission_missing'
  );
  const reply = await workbench.awaitTurn(branch, { executionId, timeoutMs: 30000 });
  evidence.contextIsolated = contextIsolated;
  evidence.sentOnce =
    reply.status === 'answered' &&
    reply.content === replacementAnswer &&
    (await wait(
      `(async()=>{
      const api=window.pilotAPI;
      const [{sessions},tasks,{ok,archive}]=await Promise.all([api.getInitState(),api.backgroundTasks(),api.loadWorkbenchDrafts()]);
      const children=sessions.filter(s=>s.forkedFrom?.sessionId===${literal(parent)});
      const jobs=tasks.filter(t=>t.sessionId===${literal(branch)});
      const messages=children[0]?.messages;
      const expected=${literal([question, answer, replacement, replacementAnswer])};
      const transcript=document.querySelector('.chat-scroll');
      return children.length===1 && children[0].id===${literal(branch)} &&
        messages.length===4 && messages.every((m,i)=>m.content===expected[i]) &&
        messages[3].id===${literal(reply.replyId)} && messages[3].executionId===${literal(executionId)} &&
        jobs.length===1 && jobs[0].id===${literal(executionId)} && jobs[0].status==='completed' && jobs[0].source==='chat' &&
        transcript?.textContent.includes(${literal(replacementAnswer)}) &&
        !transcript.textContent.includes(${literal(originalAnswer)}) &&
        ok && !archive?.drafts?.[${literal(branch)}] && ${ready(branch, '')};
    })()`,
      'branch_submission_count'
    ));

  await click('button[aria-label="返回原会话"]', 'branch_parent_link_missing');
  evidence.returnedToOrigin = await wait(
    ready(parent, unsent) +
      ` && !!document.querySelector('[data-message-id="${anchor}"] button[aria-label="查看分支"]')`,
    'branch_origin_draft_lost'
  );
  evidence.parentIntact = await wait(
    `(async()=>{
    const api=window.pilotAPI;
    const [{sessions},tasks]=await Promise.all([api.getInitState(),api.backgroundTasks()]);
    const source=sessions.find(s=>s.id===${literal(parent)});
    const jobs=tasks.filter(t=>t.sessionId===${literal(parent)});
    const expected=${literal([question, answer, original, originalAnswer])};
    return source?.messages.length===4 && source.messages.every((m,i)=>m.content===expected[i]) &&
      source.messages[1].id===${literal(first.replyId)} && source.messages[2].id===${literal(anchor)} &&
      source.messages[3].id===${literal(second.replyId)} && jobs.length===2 &&
      jobs.every(job=>job.status==='completed' && source.messages.some(m=>m.executionId===job.id));
  })()`,
    'branch_parent_mutated'
  );

  // Remove only the synthetic input so later checks reuse a clean composer.
  await workbench.evaluate(`${editor}.focus(); ${editor}.select()`);
  await key(workbench, 'Backspace', 8);
  await wait(
    ready(parent, '') +
      ` && window.pilotAPI.loadWorkbenchDrafts().then(({archive})=>
    !archive?.drafts?.[${literal(parent)}])`,
    'branch_cleanup_failed'
  );
  const after = fixture.counts();
  evidence.fixtureOnly =
    !first.bundled &&
    !second.bundled &&
    !reply.bundled &&
    after.apiRequests === before.apiRequests + 3 &&
    after.liveRequests === before.liveRequests &&
    after.apiFailures === before.apiFailures;
  return { status: 'branch_verified', evidence };
}

module.exports = { verifyBranch };
