const { randomUUID } = require('node:crypto');
const { rename, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { poll } = require('./packaged-workbench.cjs');

const literal = JSON.stringify;
const editor = "document.querySelector('.composer-textarea')";
const options = "document.querySelectorAll('.mention-menu [role=option]')";
const file = '方案 A.md';
const token = '@file:"方案 A.md"';

async function press(workbench, key, windowsVirtualKeyCode) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await workbench.input('dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  }
}

// Complete a token in the middle of a real draft. The shorter name is also a
// readable file, so splitting at the first space would silently send wrong data.
async function selectFile(workbench, wait, prefix, suffix) {
  await workbench.call('openWorkbench', 'tasks');
  await wait(
    `(() => {
    const button = document.querySelector('.sidebar-new-chat[aria-label="新聊天"]:enabled');
    if (!button) return false;
    button.click();
    return true;
  })()`,
    'mention_new_chat_missing'
  );
  await wait(
    `(() => {
    const input = ${editor};
    const mode = document.querySelector('select[aria-label="回复模式"]');
    if (!input || input.value || !mode || document.querySelector('.thread-title[aria-current="page"]')) return false;
    mode.value='chat';
    mode.dispatchEvent(new Event('change', {bubbles:true}));
    input.focus();
    return document.activeElement === input;
  })()`,
    'mention_composer_missing'
  );
  await workbench.input('insertText', { text: prefix + suffix });
  await wait(
    `(() => {
    const input = ${editor};
    if(input?.value !== ${literal(prefix + suffix)} || document.activeElement !== input ||
       document.querySelector('select[aria-label="回复模式"]')?.value !== 'chat') return false;
    input.setSelectionRange(${prefix.length},${prefix.length});
    return true;
  })()`,
    'mention_draft_not_ready'
  );
  await workbench.input('insertText', { text: '@方案' });
  const choice = await wait(
    `(() => {
    const input = ${editor};
    const list = document.querySelector('.mention-menu [role=listbox][aria-busy=false]');
    const items = [...${options}];
    if (!list?.checkVisibility() || input?.getAttribute('aria-controls') !== list.id ||
        !items.some(option=>option.title==='@file:方案')) return false;
    const current = items.findIndex(o=>o.id===input.getAttribute('aria-activedescendant'));
    const target = items.findIndex(o=>o.title===${literal(token)});
    if (current < 0 || target < 0 || !items[target].checkVisibility()) return false;
    return {down: (target-current+items.length)%items.length};
  })()`,
    'mention_choices_missing'
  );
  for (let i = 0; i < choice.down; i++) await press(workbench, 'ArrowDown', 40);
  await wait(
    `[...${options}].some(o=>o.title===${literal(token)} && o.getAttribute('aria-selected')==='true' &&
    o.id===${editor}.getAttribute('aria-activedescendant'))`,
    'mention_keyboard_selection_missing'
  );
  await press(workbench, 'Enter', 13);
  return wait(
    `(() => {
    const input = ${editor};
    return !document.querySelector('.mention-menu') && document.activeElement===input &&
      input.value===${literal(prefix + token + suffix)} && input.selectionStart===${prefix.length + token.length} &&
      input.selectionEnd===input.selectionStart;
  })()`,
    'mention_wrong_insert'
  );
}

async function verifyMentions({ workbench, fixture, begin }) {
  const prefix = '请概述资料 ' + randomUUID().slice(0, 8) + ' ';
  const suffix = '，只需一句话。';
  const question = prefix + token + suffix;
  const followup = '请复述你刚才的回答。';
  const answer = '资料包含一则引用示例。';
  const nextAnswer = '上一条回答提到了一则引用示例。';
  const start = randomUUID();
  const end = randomUUID();
  const neighbor = randomUUID();
  const replacement = randomUUID();
  const example = '示例 @file:方案';
  const body = [start, '', example, end].join('\n');
  const source = path.join(workbench.workspace, file);
  const moved = path.join(workbench.workspace, '.' + randomUUID());
  await writeFile(source, body, { flag: 'wx' });
  await writeFile(path.join(workbench.workspace, '方案'), neighbor, { flag: 'wx' });
  const reference = literal({ type: 'referenced_file', target: file, text: body });
  const excluded = [start, example, end, neighbor, replacement];
  const evidence = { exactPayload: false, nextTurnIsolated: false };
  await begin([
    {
      text: answer,
      inspectMessages(messages) {
        const payload = literal(messages);
        evidence.exactPayload =
          payload.split(start).length === 2 &&
          payload.split(end).length === 2 &&
          !payload.includes(neighbor) &&
          messages.some(
            (m) =>
              m.role === 'user' &&
              typeof m.content === 'string' &&
              m.content.includes(question) &&
              m.content.includes(reference)
          );
      }
    },
    {
      text: nextAnswer,
      inspectMessages(messages) {
        const payload = literal(messages);
        evidence.nextTurnIsolated =
          !excluded.some((value) => payload.includes(value)) &&
          messages.some((m) => m.role === 'user' && m.content === followup);
      }
    }
  ]);
  const before = fixture.counts();
  const initialJobs = (await workbench.call('backgroundTasks')).map((job) => job.id);
  const wait = (script, code) => poll(() => workbench.evaluate(script), 10000, code);
  const unsent = async () =>
    fixture.counts().apiRequests === before.apiRequests &&
    (await workbench.evaluate(`(async()=>{
      const api=window.pilotAPI;
      const [{sessions},jobs] = await Promise.all([api.getInitState(),api.backgroundTasks()]);
      return jobs.every(job=>${literal(initialJobs)}.includes(job.id)) &&
        !sessions.some(s=>s.messages.some(m=>m.role==='user' && m.content.includes(${literal(prefix)})));
    })()`));
  evidence.keyboardInserted = await selectFile(workbench, wait, prefix, suffix);
  evidence.noAutoSubmit = await unsent();
  if (!evidence.noAutoSubmit) throw new Error('mention_chosen_and_sent');

  // Remove the picked document after completion. An existing prefix must not
  // satisfy the reference. Restore the file and resubmit the untouched draft.
  await rename(source, moved);
  await press(workbench, 'Enter', 13);
  evidence.missingDraftRetained = await wait(
    `(async()=>{
    const error=document.querySelector('.composer-feedback[role=alert]')?.textContent;
    if(!error || !/引用|文件/.test(error) || document.querySelector('.check-submission')) return false;
    const {ok,persistent,archive}=await window.pilotAPI.loadWorkbenchDrafts();
    const draft=archive?.drafts?.[archive.activeId];
    return ok && persistent && draft?.prompt===${literal(question)} && !draft.unconfirmed &&
      ${editor}?.value===draft.prompt && !document.querySelector('.mention-menu');
  })()`,
    'mention_missing_draft_lost'
  );
  evidence.missingBlocked = await unsent();
  if (!evidence.missingBlocked) throw new Error('mention_missing_submitted');
  await rename(moved, source);
  await workbench.evaluate(`${editor}.focus()`);
  await press(workbench, 'Enter', 13);
  const id = await wait(
    `window.pilotAPI.getInitState().then(({sessions})=>
    sessions.find(s=>s.messages[0]?.role==='user' && s.messages[0].content===${literal(question)})?.id)`,
    'mention_submission_missing'
  );
  const first = await workbench.awaitTurn(id, { timeoutMs: 30000 });
  await wait(
    `(async () => {
    const input=${editor};
    const jobs=await window.pilotAPI.backgroundTasks();
    if(!jobs.some(job=>job.sessionId===${literal(id)} && job.status==='completed')) return false;
    if(document.querySelector('.thread-item.active')?.dataset.sessionId!==${literal(id)} ||
      !input || input.value || input.readOnly || input.disabled) return false;
    input.focus();
    return document.activeElement===input;
  })()`,
    'mention_followup_unavailable'
  );
  await writeFile(source, replacement);
  await workbench.input('insertText', { text: followup });
  await wait(`${editor}?.value===${literal(followup)}`, 'mention_followup_not_typed');
  await press(workbench, 'Enter', 13);
  const second = await workbench.awaitTurn(id, { after: first.replyId, timeoutMs: 30000 });
  const results = await wait(
    `(async()=>{
    const api=window.pilotAPI;
    const [{sessions},tasks,{ok,archive}]=await Promise.all([api.getInitState(),api.backgroundTasks(),api.loadWorkbenchDrafts()]);
    const messages=sessions.find(s=>s.id===${literal(id)})?.messages;
    const jobs=tasks.filter(job=>!${literal(initialJobs)}.includes(job.id));
    if(!ok || archive?.drafts?.[${literal(id)}] || ${editor}?.value!=='' || !messages || messages.length<4 ||
       Object.values(archive?.drafts??{}).some(d=>d.prompt===${literal(question)}) ||
       jobs.some(job=>job.status!=='completed')) return false;
    const pin=messages[0].mentionPin;
    const expected=${literal([question, answer, followup, nextAnswer])};
    return {
      metadataOnly: !!pin && Object.keys(pin).sort().join(',')==='digest,tokens' &&
        typeof pin.digest==='string' && /^[0-9a-f]{64}$/.test(pin.digest) &&
        Array.isArray(pin.tokens) && pin.tokens.length===1 && pin.tokens[0]===${literal(token)} &&
        !messages[2].mentionPin && !${literal(excluded)}.some(value=>JSON.stringify(messages).includes(value)),
      originalQuestions:messages.length===expected.length && messages.every((m,i)=>
        m.role===(i%2?'assistant':'user') && m.content===expected[i]),
      distinctJobs:jobs.length===2 && messages[1].id===${literal(first.replyId)} &&
        messages[3].id===${literal(second.replyId)} && messages[0].executionId!==messages[2].executionId &&
        [0,2].every(i=>jobs.some(job=>job.sessionId===${literal(id)} && job.id===messages[i].executionId &&
          job.id===messages[i+1].executionId))
    };
  })()`,
    'mention_transcript_not_ready'
  );
  const after = fixture.counts();
  const requests = after.apiRequests - before.apiRequests;
  evidence.metadataOnly = results.metadataOnly === true;
  evidence.originalQuestions = results.originalQuestions === true;
  evidence.sentOnce = results.distinctJobs === true && requests === 2;
  evidence.fixtureOnly =
    [first, second].every((reply) => !reply.bundled && !reply.calls.length && reply.status === 'answered') &&
    after.liveRequests === before.liveRequests &&
    after.apiFailures === before.apiFailures;
  return {
    status: Object.values(evidence).every((value) => value === true)
      ? 'mentions_verified'
      : 'mentions_inconsistent',
    evidence,
    duplicateSubmissions: Math.max(0, requests - 2)
  };
}

module.exports = { verifyMentions };
