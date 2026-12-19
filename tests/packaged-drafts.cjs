const { randomUUID } = require('node:crypto');
const { lstat } = require('node:fs/promises');
const path = require('node:path');
const { poll } = require('./packaged-workbench.cjs');

const waitMs = 10000;
const editor = "document.querySelector('.composer-textarea')";

async function pressKey(workbench, key, windowsVirtualKeyCode) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    await workbench.input('dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode });
  }
}

async function composer(workbench, matches, code) {
  return poll(
    async () => {
      const view = await workbench.evaluate(`(() => {
      const input = ${editor};
      const select = document.querySelector('select[aria-label="回复模式"]');
      if (!input || !select) return;
      const images = [...document.querySelectorAll('.composer-attachments img')];
      return {
        prompt: input.value, mode: select.value,
        images: images.map(img => img.complete && img.naturalWidth && img.naturalHeight ? img.src : null),
        other: [...document.querySelectorAll('.restore-blank-draft:enabled')].map(btn => btn.textContent)
      };
    })()`);
      return view && matches(view) && view;
    },
    waitMs,
    code
  );
}

async function saved(workbench, matches, code) {
  return poll(
    async () => {
      const result = await workbench.call('loadWorkbenchDrafts');
      if (!result?.ok || result.persistent !== true) throw new Error('draft_persistence_unavailable');
      const drafts = result.archive?.drafts ?? {};
      const active = result.archive?.activeId;
      return matches(drafts, active) && { drafts, active };
    },
    waitMs,
    code
  );
}

// A load can see the in-memory revision during the 180 ms write coalescing
// interval. Wait for two identical disk reads before stopping the process.
async function encryptedArchive(artifact, root, marker, preview) {
  const file = path.join(root, 'workbench-drafts.json');
  let prior;
  return poll(
    async () => {
      const bytes = await artifact(root, file, 8 * 1024 * 1024);
      if (!bytes) return false;
      const stable = prior?.equals(bytes);
      prior = bytes;
      if (!stable) return false;
      const envelope = JSON.parse(bytes.toString('utf8'));
      if (envelope?.version !== 1 || typeof envelope.ciphertext !== 'string' || !envelope.ciphertext) {
        throw new Error('draft_encryption_missing');
      }
      const payload = Buffer.from(envelope.ciphertext, 'base64');
      if (
        payload.toString('base64') !== envelope.ciphertext ||
        [marker, preview].some((value) => bytes.includes(value) || payload.includes(value))
      ) {
        throw new Error('draft_encryption_invalid');
      }
      return true;
    },
    waitMs,
    'draft_not_on_disk'
  );
}

async function startDraft(workbench, prompt, mode) {
  await poll(
    () =>
      workbench.evaluate(`(() => {
    const button = document.querySelector('.sidebar-new-chat[aria-label="新聊天"]:enabled');
    if (!button) return false;
    button.click();
    return true;
  })()`),
    waitMs,
    'draft_new_chat_unavailable'
  );
  await composer(
    workbench,
    (view) => !view.prompt && !view.images.length && view.mode === 'auto',
    'draft_not_empty'
  );
  await workbench.evaluate(`(() => {
    const select = document.querySelector('select[aria-label="回复模式"]');
    select.value = ${JSON.stringify(mode)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    ${editor}.focus();
  })()`);
  await workbench.input('insertText', { text: prompt });
  await composer(workbench, (view) => view.prompt === prompt && view.mode === mode, 'draft_input_failed');
}

async function pasteImage(workbench) {
  // Send a real PNG through the editor's paste handler without touching the system clipboard.
  const handled = await workbench.evaluate(`(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 36;
    canvas.height = 24;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#2863b8';
    ctx.fillRect(0, 0, 36, 24);
    ctx.fillStyle = '#ffc064';
    ctx.fillRect(10, 4, 16, 16);
    const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([png], 'draft.png', { type: 'image/png' }));
    return !${editor}.dispatchEvent(new ClipboardEvent('paste', {
      bubbles: true, cancelable: true, clipboardData: data
    }));
  })()`);
  if (!handled) throw new Error('draft_paste_not_handled');
  const view = await composer(
    workbench,
    (view) => view.images.length === 1 && view.images[0]?.startsWith('data:image/png;'),
    'draft_preview_missing'
  );
  return view.images[0];
}

async function restore(workbench, prompt, mode) {
  const selected = await workbench.evaluate(`(() => {
    if (${editor}?.value === ${JSON.stringify(prompt)}) return true;
    const button = [...document.querySelectorAll('.restore-blank-draft:enabled')]
      .find(btn => btn.textContent.includes(${JSON.stringify(prompt.split('\n')[0])}));
    button?.click();
    return Boolean(button);
  })()`);
  if (!selected) throw new Error('draft_restore_button_missing');
  return composer(
    workbench,
    (view) =>
      view.prompt === prompt &&
      view.mode === mode &&
      (mode === 'plan' ? view.images.length === 1 && view.images[0] : !view.images.length),
    'draft_restore_failed'
  );
}

async function activity(workbench, marker, chat) {
  // Return only identifiers and mode evidence. Do not export messages, settings or session contents.
  return workbench.evaluate(`(async () => {
    const api = window.pilotAPI;
    const [{ sessions }, tasks] = await Promise.all([api.getInitState(), api.backgroundTasks()]);
    return {
      sessions: sessions.map(item => item.id),
      jobs: tasks.map(({id,sessionId,status,source}) => ({id,sessionId,status,source})),
      users: sessions.flatMap(session => session.messages.filter(row => row.role === 'user' &&
        row.content.includes(${JSON.stringify(marker)})).map(row => ({
          id: row.id, sessionId: session.id, executionId: row.executionId, mode: row.executionMode,
          matches: row.content === ${JSON.stringify(chat)},
          replies: session.messages.filter(item => item.role === 'assistant' && item.executionId === row.executionId)
            .map(item => item.id),
          attachments: row.attachments?.length ?? 0
        })))
    };
  })()`);
}

async function verifyWorkbenchDrafts({ workbench, fixture, begin, restart, artifact, timeoutMs }) {
  const marker = randomUUID().slice(0, 12);
  const title = '规划草稿 ' + marker;
  const plan = title + '\n保留这张截图和第二行文字。';
  const chat = '请仅回复草稿已收到 ' + marker;
  const text = '草稿已收到 ' + marker;
  await begin([{ text }]);
  await workbench.call('openWorkbench', 'tasks');
  const before = fixture.counts();
  const baseline = await activity(workbench, marker, chat);
  const changes = async () => {
    const state = await activity(workbench, marker, chat);
    return {
      users: state.users,
      jobs: state.jobs.filter((job) => !baseline.jobs.some((row) => row.id === job.id)),
      sessions: state.sessions.filter((id) => !baseline.sessions.includes(id))
    };
  };
  const reload = async () => {
    workbench = await restart();
    await workbench.call('openWorkbench', 'tasks');
  };
  await startDraft(workbench, plan, 'plan');
  const preview = await pasteImage(workbench);
  const first = await saved(
    workbench,
    (drafts, id) =>
      drafts[id]?.prompt === plan &&
      drafts[id].mode === 'plan' &&
      drafts[id].images?.[0]?.preview === preview,
    'draft_image_not_saved'
  );
  const image = first.drafts[first.active].images[0];
  const dataRoot = path.resolve(workbench.workspace, '..', 'profile', 'petpilot-data');
  const imageRoot = path.join(dataRoot, 'attachments');
  const onDisk = () => encryptedArchive(artifact, dataRoot, marker, preview);
  const original = await artifact(imageRoot, image.path, 65536);
  const hasPlan = (drafts) => {
    const draft = drafts[first.active];
    return (
      draft?.prompt === plan &&
      draft.mode === 'plan' &&
      draft.images.length === 1 &&
      draft.images[0].path === image.path &&
      draft.images[0].preview === preview
    );
  };
  await startDraft(workbench, chat, 'chat');
  const both = await saved(
    workbench,
    (drafts, id) => drafts[id]?.prompt === chat && hasPlan(drafts),
    'draft_pair_not_saved'
  );
  const hasChat = (drafts) =>
    drafts[both.active]?.prompt === chat &&
    drafts[both.active].mode === 'chat' &&
    drafts[both.active].images.length === 0 &&
    drafts[both.active].attachments.length === 0;
  const evidence = {
    persistent: await onDisk(),
    draftsIsolated: first.active !== both.active && hasChat(both.drafts)
  };

  await reload();
  const pair = await saved(
    workbench,
    (drafts, id) => id === both.active && hasChat(drafts) && hasPlan(drafts),
    'draft_pair_not_restored'
  );
  const active = await composer(
    workbench,
    (view) => view.prompt === chat && view.other.some((label) => label.includes(title)),
    'draft_active_missing'
  );
  evidence.activeRestored = pair.active === both.active && active.mode === 'chat' && !active.images.length;
  const reopened = await restore(workbench, plan, 'plan');
  evidence.otherRestored = reopened.other.some((label) => label.includes(chat));
  const restored = await artifact(imageRoot, image.path, 65536);
  evidence.imageRestored =
    reopened.images[0] === preview &&
    original?.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    restored?.equals(original) === true;
  await restore(workbench, chat, 'chat');
  const idle = await changes();
  evidence.noAutoSubmit =
    !idle.users.length &&
    !idle.jobs.length &&
    !idle.sessions.length &&
    fixture.counts().apiRequests === before.apiRequests &&
    fixture.counts().liveRequests === before.liveRequests;
  if (!Object.values(evidence).every((value) => value === true))
    return { status: 'draft_restore_failed', evidence };

  await workbench.evaluate(`${editor}.focus()`);
  await pressKey(workbench, 'Enter', 13);
  const user = await poll(async () => (await changes()).users[0], waitMs, 'draft_send_missing');
  const reply = await workbench.awaitTurn(user.sessionId, { executionId: user.executionId, timeoutMs });
  const sentOnce = async () => {
    const { sessions, jobs, users } = await changes();
    return (
      sessions.length === 1 &&
      sessions[0] === user.sessionId &&
      users.length === 1 &&
      users[0].id === user.id &&
      users[0].matches &&
      users[0].executionId === user.executionId &&
      users[0].sessionId === user.sessionId &&
      users[0].replies.length === 1 &&
      users[0].replies[0] === reply.replyId &&
      users[0].mode === 'chat' &&
      !users[0].attachments &&
      jobs.length === 1 &&
      jobs[0].source === 'chat' &&
      jobs[0].id === user.executionId &&
      jobs[0].sessionId === user.sessionId &&
      jobs[0].status === 'completed'
    );
  };
  evidence.sentOnce =
    reply.status === 'answered' &&
    reply.content.includes(text) &&
    (await poll(sentOnce, waitMs, 'draft_send_not_settled'));
  const noChat = (drafts) =>
    !drafts[both.active] &&
    !Object.values(drafts).some((draft) => draft.prompt === chat || draft.unconfirmed?.input.prompt === chat);
  await saved(workbench, (drafts) => noChat(drafts) && hasPlan(drafts), 'draft_after_send_not_saved');
  await onDisk();
  await reload();
  await saved(workbench, (drafts) => noChat(drafts) && hasPlan(drafts), 'draft_after_send_missing');
  const after = await composer(
    workbench,
    (view) => view.prompt === plan || view.other.some((label) => label.includes(title)),
    'draft_other_missing'
  );
  evidence.sentCleared = after.prompt !== chat && !after.other.some((label) => label.includes(chat));
  const retained = await restore(workbench, plan, 'plan');
  evidence.otherRetained = retained.images[0] === preview;

  await workbench.evaluate(`(() => {
    document.querySelector('button[aria-label="移除剪贴板截图"]').click();
    ${editor}.focus();
    ${editor}.select();
  })()`);
  await pressKey(workbench, 'Backspace', 8);
  const blank = (view) =>
    !view.prompt && !view.images.length && !view.other.some((label) => label.includes(marker));
  const cleared = (drafts) =>
    noChat(drafts) &&
    !drafts[first.active] &&
    !Object.values(drafts).some(
      (draft) => draft.prompt.includes(marker) || draft.images.some((item) => item.path === image.path)
    );
  await composer(workbench, blank, 'draft_clear_input_failed');
  const remaining = await saved(workbench, cleared, 'draft_clear_not_saved');
  if (Object.keys(remaining.drafts).length) await onDisk();
  else {
    await poll(
      () =>
        lstat(path.join(dataRoot, 'workbench-drafts.json'))
          .then(() => false)
          .catch((error) => {
            if (error.code !== 'ENOENT') throw error;
            return true;
          }),
      waitMs,
      'draft_archive_not_removed'
    );
  }
  await reload();
  await composer(workbench, blank, 'draft_clear_not_restored');
  const final = await saved(workbench, cleared, 'draft_resurrected');
  evidence.manualCleared = cleared(final.drafts);
  evidence.noReplay = await sentOnce();
  const counts = fixture.counts();
  evidence.fixtureOnly =
    !reply.bundled &&
    counts.apiRequests === before.apiRequests + 1 &&
    counts.liveRequests === before.liveRequests &&
    counts.apiFailures === before.apiFailures;
  return { reply, evidence };
}

module.exports = { verifyWorkbenchDrafts };
