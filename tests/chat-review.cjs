// Reuse the workbench built by chat-find, with the real preload and a private
// profile. The window sees two same-named files with separate review receipts.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ipcMain } = require('electron');

module.exports = async function checkChatReview(win, scratch, copied) {
  const wc = win.webContents;
  const js = (script) => wc.executeJavaScript(script);
  const until = async (condition) => {
    for (let i = 0; i < 150; i++) {
      if (await (typeof condition === 'string' ? js(condition) : condition())) return;
      await delay(20);
    }
    assert.fail(
      'Missing review state ' + String(condition) + '\n' + (await js('document.body.innerText.slice(-550)'))
    );
  };
  const get = (selector) => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const click = async (selector) => {
    await until(get(selector) + '?.checkVisibility() && !' + get(selector) + '.disabled');
    await js(get(selector) + '.click()');
  };
  const key = async (name, modifiers = 0) => {
    for (const type of ['keyDown', 'keyUp']) {
      await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type,
        key: name,
        code: name,
        windowsVirtualKeyCode: { PageDown: 34, Tab: 9, Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40 }[
          name
        ],
        modifiers,
        text: type === 'keyDown' && name === 'Enter' && !modifiers ? '\r' : ''
      });
    }
  };
  const focused = (selector) => until('document.activeElement===' + get(selector));
  const fits = async (selector) => {
    assert.ok(
      await js(`(() => {
        const element = ${get(selector)};
        const bounds = element.getBoundingClientRect();
        return innerWidth === 390 && bounds.left >= 0 && bounds.right <= innerWidth &&
          element.scrollWidth <= element.clientWidth;
      })()`),
      selector + ' fits in a 390px window'
    );
  };
  const reachable = async (selector) => {
    await until('!!' + get(selector));
    await js(get(selector) + '.scrollIntoView({block:"center", inline:"nearest", behavior:"instant"})');
    await until(`(() => {
      const control=${get(selector)};
      const rect=control.getBoundingClientRect();
      return rect.width >= 24 && rect.height >= 24 && rect.left >= 0 && rect.right <= innerWidth &&
        document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2)?.closest("button, summary, textarea")===control;
    })()`);
  };
  const activate = async (selector) => {
    await until('!!' + get(selector));
    await js(get(selector) + '.focus()');
    await focused(selector);
    await key('Enter');
  };
  const type = (text) => wc.debugger.sendCommand('Input.insertText', { text });
  const copySelection = async (selector, expected) => {
    const previousCopies = copied.length;
    assert.equal(await js('getComputedStyle(' + get(selector) + ').userSelect'), 'text');
    await js(`(() => {
      const range = document.createRange();
      range.selectNodeContents(${get(selector)});
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    })()`);
    assert.equal(await js('window.getSelection().toString()'), expected);
    await click('.chat-copy-selection');
    assert.equal(await js('!!' + get('.chat-quote-selection')), false);
    await until(() => copied.length > previousCopies);
    assert.deepEqual(copied.slice(previousCopies), [expected]);
    await js('window.getSelection().removeAllRanges()');
  };
  const field = '.composer-textarea';
  const editor = '.review-editor textarea';
  const toggle = '.review-replacement-toggle';
  const replacement = 'textarea.review-replacement-input';
  const code = '.review-replacement code';
  const shortcut = process.platform === 'darwin' ? 4 : 2;
  const draft = '.composer-source-quote[data-quote-kind="review"]';
  const sent = '.sent-source-quote[data-quote-kind="review"]';
  const count = (n) => until('document.querySelectorAll(' + JSON.stringify(draft) + ').length===' + n);
  const show = async (width) => {
    win.setContentSize(width, 750);
    await win.loadFile(path.join(scratch, 'find.html'));
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until('!!' + get('.chat-scroll .turn-changes[data-turn-id="reply"]'));
  };

  const before = '  return round(total);';
  const after = '  return floor(total); // ' + 'long-line'.repeat(24);
  const tests = 'expect(value).toBe(7);';
  const price = {
    commentPath: 'src/index.ts',
    commentRevision: 'a'.repeat(64),
    revision: 'b'.repeat(64),
    blocks: [{ id: 'block-1', start: 1, end: 3, state: 'active' }],
    lines: [
      { kind: 'context', oldLine: 24, newLine: 24, text: 'function price(total) {' },
      { kind: 'remove', oldLine: 25, text: before },
      { kind: 'add', newLine: 25, text: after }
    ],
    additions: 1,
    deletions: 1,
    truncated: false,
    canRevert: true
  };
  const spec = {
    commentPath: 'test/index.ts',
    commentRevision: 'c'.repeat(64),
    lines: [{ kind: 'add', newLine: 1, text: tests }],
    additions: 1,
    deletions: 0,
    truncated: false,
    canRevert: true
  };
  const reviews = { price, spec };
  const session = {
    id: 'comments',
    title: '结算金额',
    workspaceDir: scratch,
    screenActions: [],
    messages: [
      { id: 'ask', role: 'user', content: '核对金额和用例。' },
      { id: 'reply', role: 'assistant', content: '已修改。', runStatus: 'completed' }
    ],
    fileDiffs: Object.entries(reviews).map(([id, review]) => ({
      id,
      messageId: 'reply',
      filePath: path.join(scratch, review.commentPath),
      operation: id === 'price' ? 'edit' : 'write',
      existedBefore: id === 'price',
      review: {},
      timestamp: 1
    }))
  };
  let archive;
  const success = { ok: true, persistent: true };
  const requests = [];
  const receipt = Promise.withResolvers();
  const tasks = [];
  const resumes = [];
  const resumeReceipt = Promise.withResolvers();
  const handlers = {
    'pilot:license-status': () => ({ activated: true }),
    'pilot:get-init-state': () => ({
      sessions: [session],
      permissions: { platform: process.platform, accessibility: true, screenRecording: true },
      settings: {
        ai: { modelMode: 'auto' },
        pet: {},
        automations: [],
        eventRules: [],
        customSkills: [],
        workspaceDir: scratch,
        workbenchTheme: 'light'
      }
    }),
    'pilot:background-tasks': () => tasks,
    'pilot:resume-task': (_, input) => {
      resumes.push(input);
      return resumeReceipt.promise;
    },
    'pilot:claude-commands-list': () => [],
    'pilot:mention-files': () => [],
    'pilot:skills-discover': () => [],
    'pilot:get-queued-turns': () => ({ ok: true, turns: [] }),
    'pilot:get-live-command': () => null,
    'pilot:turn-checkpoint-record': () => true,
    'pilot:load-workbench-drafts': () => ({ ...success, archive }),
    'pilot:save-workbench-drafts': (_, value) => {
      archive = JSON.parse(JSON.stringify(value));
      return success;
    },
    'pilot:review-file-change': (_, target) => {
      assert.equal(target.sessionId, session.id);
      return reviews[target.diffId];
    },
    'pilot:send-prompt': (_, input) => {
      requests.push(input);
      return receipt.promise;
    }
  };
  const first = '.chat-scroll [data-diff-id="price"] ';
  const second = '#workbench-inspector [data-diff-id="spec"] ';
  const removed = first + '[data-kind="remove"] .change-comment';
  const added = first + '[data-kind="add"] .change-comment';
  const original = '保留四舍五入。';
  const edited = '保留四舍五入。\n负数也要核对。';
  const example = '加一个 6.5 的边界用例。';
  const suggestion = '\tconst value = Number(total);  \n\treturn Math.round(value); ';
  const suggested = draft + ':nth-child(3)';
  const question = '请逐条解释是否应该修改，先不要写文件。';
  for (const [channel, handler] of Object.entries(handlers)) ipcMain.handle(channel, handler);
  wc.debugger.attach();
  try {
    await show(390);
    await click(first + '.file-change-toggle');
    await until('!!' + get(first + '.change-lines code'));
    assert.equal(await js('!!' + get(first + '[data-kind="context"] .change-comment')), false);
    const previous = copied.length;
    await click(first + '.change-copy');
    await until(() => copied.length > previous);
    assert.deepEqual(copied.slice(previous), [' function price(total) {\n-' + before + '\n+' + after]);

    await click(first + '.change-block input');
    await until('!!' + get(first + '.change-undo-selected'));
    await reachable(added);
    assert.match(await js(get(added) + '.getAttribute("aria-label")'), /25/);
    assert.equal(await js(get(removed) + '.tabIndex'), 0);
    assert.equal(await js(get(added) + '.tabIndex'), -1);
    await js(get(removed) + '.focus()');
    await key('ArrowDown');
    await focused(added);
    await key('Enter');
    await focused(editor);
    assert.equal(await js(get(editor) + '.labels.length'), 1);
    assert.ok(await js(get('.review-save') + '.disabled'));
    await type('取消这条批注。');
    await key('Tab');
    await focused(toggle);
    await reachable(toggle);
    assert.equal(await js(get(toggle) + '.getAttribute("aria-expanded")'), 'false');
    await key('Enter');
    await focused(replacement);
    await reachable(replacement);
    await fits('.review-editor');
    assert.equal(await js(get(replacement) + '.labels.length'), 1);
    assert.equal(await js('getComputedStyle(document.activeElement).outlineStyle'), 'solid');
    assert.ok(await js(get('.review-save') + '.disabled'));
    await type(' \t ');
    assert.ok(await js(get('.review-save') + '.disabled'));
    await js('document.activeElement.select()');
    await type('x'.repeat(4000));
    assert.equal(await js(get('.review-save') + '.disabled'), false);
    await type('x');
    await until('!!' + get('.review-editor [role="alert"]'));
    assert.ok(await js(get('.review-save') + '.disabled'));
    await key('Enter', shortcut);
    await focused(replacement);
    await count(0);
    await key('Escape');
    await focused(added);
    assert.equal(await js('getComputedStyle(document.activeElement).outlineStyle'), 'solid');
    await count(0);
    assert.equal(await js(get(field) + '.value'), '');
    await key('ArrowUp');
    await focused(removed);
    await key('Enter');
    await focused(editor);
    assert.equal(await js('!!' + get(toggle)), false, 'Removed lines only allow comments');
    assert.equal(await js(get(editor) + '.value'), '');
    await type(original);
    await reachable('.review-save');
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', isComposing: true, ctrlKey: true, bubbles: true
    }))`);
    await focused(editor);
    await count(0);
    await key('Enter', shortcut);
    await count(1);
    await focused(field);
    assert.match(await js(get(field) + '.value'), /批注/);
    assert.equal(await js(get(first + '.change-block input') + '.checked'), true);
    await click(first + '.change-undo-selected');
    await click(first + '.change-cancel');
    await focused(first + '.change-undo-selected');
    await count(1);
    await js(get(field) + '.focus();' + get(field) + '.select()');
    await type(question);

    await activate(added);
    await focused(editor);
    await type('移除这条临时批注。');
    await click('.review-save');
    await count(2);
    await click(draft + ':nth-child(2) .source-remove');
    await count(1);
    // Keep an inline editor open while the composer saves a newer version of the same comment.
    await activate(removed);
    await focused(first + editor);
    await type('过期编辑');
    await reachable(draft + ' .review-edit');
    await activate(draft + ' .review-edit');
    await focused(draft + ' ' + editor);
    assert.equal(await js('document.activeElement.value'), original);
    await js('document.activeElement.select()');
    await type(edited);
    await click(draft + ' .review-save');
    await until(get(draft + ' .review-comment') + '?.textContent===' + JSON.stringify(edited));
    await click(first + '.review-save');
    await until('!!' + get(first + '.review-editor [role="alert"]'));
    await js(get(first + editor) + '.focus()');
    await key('Escape');
    await focused(removed);
    await until(() => archive?.drafts.comments?.sourceQuotes?.[0]?.comment === edited);

    await show(1070);
    await count(1);
    await click('[aria-label="展开检视器"]');
    await click('#workbench-inspector .insp-tab:nth-child(3)');
    await click(second + '.file-change-toggle');
    await activate(second + '[data-kind="add"] .change-comment');
    await focused(editor);
    await type(example);
    await activate(field);
    await focused(editor);
    await until(get('.topbar-title .phase-badge') + '?.textContent.includes("批注")');
    assert.equal(requests.length, 0, 'Do not send while an inspector comment has unsaved changes');
    await click('.review-save');
    await count(2);
    await until(() => archive.drafts.comments.sourceQuotes?.length === 2);

    // A replacement alone is a complete review. Preserve indentation and strip only the final newline.
    await click(first + '.file-change-toggle');
    await activate(added);
    await focused(editor);
    await activate(toggle);
    await focused(replacement);
    await type(suggestion.replace('\n', '\r\n'));
    await key('Enter');
    assert.equal(await js(get(replacement) + '.value'), suggestion + '\n');
    await activate(field);
    await focused(replacement);
    assert.equal(requests.length, 0, 'Do not send while only replacement code is unsaved');
    await key('Enter', shortcut);
    await focused(field);
    await count(3);
    await until(() => archive.drafts.comments.sourceQuotes?.length === 3);
    const saved = archive.drafts.comments.sourceQuotes;
    assert.equal(requests.length, 0, 'Saving a comment should never dispatch a prompt');
    assert.equal(new Set(saved.map((quote) => quote.id)).size, 3);
    assert.deepEqual(saved, [
      {
        id: saved[0].id,
        kind: 'review',
        sessionId: session.id,
        messageId: 'reply',
        diffId: 'price',
        path: price.commentPath,
        revision: price.commentRevision,
        lineIndex: 1,
        side: 'remove',
        line: 25,
        comment: edited
      },
      {
        id: saved[1].id,
        kind: 'review',
        sessionId: session.id,
        messageId: 'reply',
        diffId: 'spec',
        path: spec.commentPath,
        revision: spec.commentRevision,
        lineIndex: 0,
        side: 'add',
        line: 1,
        comment: example
      },
      {
        id: saved[2].id,
        kind: 'review',
        sessionId: session.id,
        messageId: 'reply',
        diffId: 'price',
        path: price.commentPath,
        revision: price.commentRevision,
        lineIndex: 2,
        side: 'add',
        line: 25,
        comment: '请按指定内容替换这一行。',
        replacement: suggestion
      }
    ]);
    assert.doesNotMatch(JSON.stringify(archive), /round\(total\)|floor\(total\)|toBe\(7\)|临时批注|过期编辑/);

    await show(390);
    await js("document.documentElement.dataset.theme='dark'");
    await count(3);
    assert.equal(await js(get(field) + '.value'), question);
    assert.equal(await js(get(suggested + ' ' + code) + '.textContent'), suggestion);
    await fits(suggested);
    assert.equal(await js(get(draft + ' .quote-label bdi') + '.textContent'), 'src/index.ts:-25');
    await click(draft + ' .quote-label');
    await until(
      get(draft + ' .quote-preview code') + '?.textContent.includes(' + JSON.stringify(before) + ')'
    );
    await click(draft + ' .quote-label');
    const other = draft + ':nth-child(2)';
    assert.equal(await js(get(other + ' .quote-label bdi') + '.textContent'), 'test/index.ts:+1');
    await reachable(other + ' .source-remove');
    reviews.spec = {
      ...spec,
      commentRevision: 'd'.repeat(64),
      lines: [{ ...spec.lines[0], text: 'replacement' }]
    };
    await click(other + ' .quote-label');
    await until('!!' + get(other + ' .quote-preview [role="alert"]'));
    assert.equal(await js('!!' + get(other + ' .quote-preview code')), false);
    await click(other + ' .quote-label');
    reviews.spec = spec;
    await click(other + ' .quote-label');
    await until(
      get(other + ' .quote-preview code') + '?.textContent.includes(' + JSON.stringify(tests) + ')'
    );
    assert.equal(requests.length, 0);
    await activate(field);
    await until(() => requests.length > 0);
    const [input] = requests;
    assert.equal(input.sessionId, session.id);
    assert.equal(input.prompt, question);
    assert.deepEqual(input.sourceQuotes, saved);
    assert.deepEqual(archive.drafts.comments.unconfirmed.input.sourceQuotes, saved);
    await count(3);
    // An acknowledgement consumes the submitted versions only.
    const newest = '这是下一轮的新批注。';
    await activate(draft + ' .review-edit');
    await focused(editor);
    await js('document.activeElement.select()');
    await type(newest);
    await click('.review-save');
    await until(get(draft + ' .review-comment') + '?.textContent===' + JSON.stringify(newest));
    const updated = suggestion.replace('Math.round(value)', 'Math.round(Math.abs(value)) * Math.sign(value)');
    await activate(suggested + ' .review-edit');
    await focused(editor);
    assert.equal(await js(get(toggle) + '.getAttribute("aria-expanded")'), 'true');
    await reachable(replacement);
    assert.equal(await js(get(replacement) + '.value'), suggestion);
    await js(get(replacement) + '.focus();' + get(replacement) + '.select()');
    await type(updated);
    await reachable('.review-save');
    await key('Enter', shortcut);
    await until(() => archive.drafts.comments.sourceQuotes?.[2]?.replacement === updated);
    assert.deepEqual(archive.drafts.comments.unconfirmed.input.sourceQuotes, saved);
    receipt.resolve({ ok: true, sessionId: session.id, executionId: 'job', requestId: input.requestId });
    await count(2);
    await until(() => !archive.drafts.comments.unconfirmed);
    assert.deepEqual(archive.drafts.comments.sourceQuotes, [
      { ...saved[0], comment: newest },
      { ...saved[2], replacement: updated }
    ]);
    assert.equal(await js(get(draft + ' .review-comment') + '.textContent'), newest);
    await click(draft + ' .source-remove');
    await count(1);
    assert.equal(await js(get(draft + ' ' + code) + '.textContent'), updated);
    await activate(draft + ' .review-edit');
    await focused(editor);
    await activate(toggle);
    assert.equal(await js('!!' + get(replacement)), false);
    assert.ok(await js(get('.review-save') + '.disabled'));
    await js(get(editor) + '.focus()');
    await type(original);
    await click('.review-save');
    await until(() => archive.drafts.comments.sourceQuotes?.[0]?.comment === original);
    assert.equal('replacement' in archive.drafts.comments.sourceQuotes[0], false);
    await click(draft + ' .source-remove');
    await count(0);
    session.messages.push({
      id: 'followup',
      role: 'user',
      executionId: 'job',
      content: question,
      sourceQuotes: saved
    });
    wc.send('pilot:session-updated', session);
    await until('document.querySelectorAll(' + JSON.stringify(sent) + ').length===3');
    assert.equal(await js(get(sent + ' .review-comment') + '.textContent'), edited);
    assert.equal(await js('!!' + get(sent + ' :is(.source-remove, .review-edit)')), false);
    await copySelection(sent + ' ' + code, suggestion);
    reviews.price = {
      ...price,
      commentRevision: undefined,
      commentPath: undefined,
      canRevert: false,
      notice: '文件已变化'
    };
    await click(sent + ' .quote-label');
    await until('!!' + get(sent + ' .quote-preview [role="alert"]'));
    await click(first + '.file-change-toggle');
    await until(get(first + '.change-notice') + '?.textContent.includes("文件已变化")');
    assert.equal(await js('!!' + get(first + '.change-comment')), false);
    assert.ok(await js('!!' + get(first + '.change-copy')));
    assert.equal(requests.length, 1);
    console.log(
      'PASS Line comments and replacements survive copy, reload and stale previews. Acknowledgements retain newer edits to either field'
    );

    // The first request was read-only. A subsequent edit stopped after verifying the second comment.
    const notes = [
      {
        ...saved[0],
        id: 'amount',
        path: 'src/features/' + 'calculateRoundedPriceForNegativeTotals'.repeat(3) + '.ts',
        comment: edited + ' 请检查 ' + 'calculatePrice'.repeat(10)
      },
      { ...saved[1], id: 'boundary', replacement: 'expect(price(6.5)).toBe(7);' }
    ];
    const instruction = '请按这两条批注修改代码并验证。';
    session.messages.push(
      {
        id: 'discussion',
        role: 'assistant',
        executionId: 'job',
        content: '建议修改。',
        runStatus: 'answered'
      },
      { id: 'fix', role: 'user', executionId: 'edit', content: instruction, sourceQuotes: notes },
      {
        id: 'partial',
        role: 'assistant',
        executionId: 'edit',
        content: '还有一处待核对。',
        runStatus: 'partially_completed'
      }
    );
    session.checkpoint = {
      userMessageId: 'fix',
      assistantMessageId: 'partial',
      checks: [],
      actionAttempted: true,
      recentActions: [],
      reviewProgress: {
        binding: 'f'.repeat(64),
        files: [
          {
            diffId: notes[1].diffId,
            revision: notes[1].revision,
            sourceStamp: { mtimeNs: '1', ctimeNs: '1' },
            writes: ['edit-spec'],
            resultStamp: { mtimeNs: '2', ctimeNs: '2' }
          }
        ],
        verified: [notes[1].id]
      }
    };
    tasks.push({
      id: 'edit',
      sessionId: session.id,
      source: 'chat',
      label: instruction,
      status: 'waiting',
      checkpointMessageId: 'partial',
      createdAt: 1,
      updatedAt: 2
    });
    const nextPrompt = '下一轮只检查格式。';
    await js(get(field) + '.focus();' + get(field) + '.select()');
    await type(nextPrompt);
    await until(() => archive.drafts.comments?.prompt === nextPrompt);
    await show(390);
    await until('innerWidth === 390 && ' + get(field) + '.value === ' + JSON.stringify(nextPrompt));
    const savedDraft = archive.drafts.comments;
    const recovery = '.chat-scroll [data-message-id="partial"] .turn-recovery';
    const progress = recovery + ' details.review-progress';
    const summary = progress + ' > summary';
    const resume = recovery + ' > button.btn-ghost';
    await reachable(summary);
    assert.equal(await js(get(summary) + '.textContent.trim()'), '上次核验 1/2 条批注');
    await click(summary);
    await until(get(progress) + '.open');
    const rows = await js(
      'Array.from(' + get(progress) + '.querySelectorAll("li"), item => item.textContent)'
    );
    assert.equal(rows.length, 2);
    for (const [index, note] of notes.entries()) {
      const row = rows.find((text) => text.includes(note.path));
      assert.ok(row?.includes(note.comment), 'Show the original comment for ' + note.path);
      assert.deepEqual(
        row.match(/已核验|待处理/g),
        [index === 1 ? '已核验' : '待处理'],
        'Match status by comment ID for ' + note.path
      );
    }
    await fits(progress);
    await copySelection(progress + ' li:first-child div', notes[0].comment);
    await copySelection(progress + ' li:last-child ' + code, notes[1].replacement);
    await activate(summary);
    await until('!' + get(progress) + '.open');
    await key('Enter');
    await until(get(progress) + '.open');
    await focused(summary);
    assert.equal(await js('getComputedStyle(document.activeElement).outlineStyle'), 'solid');
    await key('Tab');
    // Chromium adds scrollable lists to the tab order only when they overflow.
    const list = get(progress + ' ul');
    if (await js(list + '.scrollHeight > ' + list + '.clientHeight')) {
      await focused(progress + ' ul');
      assert.equal(await js('getComputedStyle(document.activeElement).outlineStyle'), 'solid');
      await js(list + '.scrollTop = 0');
      await key('PageDown');
      await until(list + '.scrollTop > 0');
      await key('Tab');
    }
    await focused(resume);
    await reachable(resume);
    assert.equal(await js(get(resume) + '.textContent.trim()'), '核对并继续批注');
    assert.equal(resumes.length, 0);
    await key('Enter');
    await until(() => resumes.length > 0);
    await until(get(resume) + '.disabled');
    await js(get(resume) + '.click()');
    resumeReceipt.resolve({ ok: true });
    await until('!' + get(resume) + '.disabled');
    assert.deepEqual(resumes, [{ sessionId: session.id, assistantMessageId: 'partial' }]);
    assert.equal(requests.length, 1);
    assert.equal(await js(get(field) + '.value'), nextPrompt);
    assert.deepEqual(archive.drafts.comments, savedDraft);
    console.log(
      'PASS Review progress survives narrow reload, copy and keyboard scrolling. Resume sends once and preserves the draft'
    );
  } finally {
    receipt.resolve();
    resumeReceipt.resolve();
    wc.debugger.detach();
    for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
  }
};
