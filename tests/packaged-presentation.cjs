const path = require('node:path');
const JSZip = require('jszip');
const { DOMParser } = require('@xmldom/xmldom');
const { poll } = require('./packaged-workbench.cjs');
const { sendFromComposer } = require('./packaged-first-turn.cjs');

// Check actual, editable OOXML independently of the assistant's success message and preview.
async function contents(bytes) {
  if (!bytes) throw Error('presentation_file_missing');
  const zip = await JSZip.loadAsync(bytes, { checkCRC32: true });
  const parts = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort();
  const pages = [];
  for (const part of parts) {
    const xml = await zip.file(part).async('string');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const paragraphs = Array.from(doc.getElementsByTagNameNS('*', 'p'))
      .map((p) =>
        Array.from(p.getElementsByTagNameNS('*', 't'))
          .map((t) => t.textContent)
          .join('')
      )
      .filter(Boolean);
    const note = zip.file(part.replace('/slides/slide', '/notesSlides/notesSlide'));
    pages.push({ paragraphs, notes: note ? await note.async('string') : '' });
  }
  return pages;
}

async function verifyPresentation({ workbench, fixture, artifact, timeoutMs }) {
  const before = fixture.counts();
  const prompt = '为新员工制作一份 6 页的仓库盘点培训 PPT，说明盘点前准备、异常处理和复核。';
  const initial = await sendFromComposer(
    { ...workbench, awaitTurn: (id, options) => workbench.awaitTurn(id, { ...options, timeoutMs }) },
    prompt,
    'auto'
  );
  const read = (file) => artifact(workbench.workspace, file, 12 * 1024 * 1024);
  const original = initial.artifacts[0];
  const bytes = await read(original);
  const expected = await contents(bytes);
  if (expected.length !== 6 || !expected[1].paragraphs[0]) throw Error('presentation_page_count');
  const reader = (reply) =>
    'document.querySelector(' +
    JSON.stringify('[data-message-id="' + reply.replyId + '"] .slide-reader') +
    ')';
  const wait = (condition, reason) => poll(() => workbench.evaluate(condition), 15000, reason);
  const view = reader(initial);
  await wait(view + "?.querySelector('.slide-pages select')?.value==='0'", 'presentation_preview_missing');
  await workbench.evaluate(view + ".querySelector('[aria-label=下一页]').click()");
  await wait(
    view +
      ".querySelector('.slide-canvas')?.innerText.includes(" +
      JSON.stringify(expected[1].paragraphs[0]) +
      ') && ' +
      view +
      ".querySelector('.slide-pages select').value==='1'",
    'presentation_navigation'
  );
  await workbench.evaluate(view + ".querySelector('.slide-actions button:last-child').click()");
  const prefix = '修改《' + path.basename(original) + '》第 2 页，';
  const input =
    "document.activeElement===document.querySelector('.composer-textarea') && document.activeElement.value===";
  await wait(input + JSON.stringify(prefix), 'presentation_wrong_page');
  const title = '仓库盘点准备复核要点（修订）';
  const suffix = '标题改成「' + title + '」';
  await workbench.input('insertText', { text: suffix });
  await wait(input + JSON.stringify(prefix + suffix), 'presentation_prompt_input');
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0 };
  for (const type of ['rawKeyDown', 'keyUp']) await workbench.input('dispatchKeyEvent', { ...enter, type });
  const reply = await workbench.awaitTurn(initial.sessionId, { after: initial.replyId, timeoutMs });
  const copy = reply.artifacts[0];
  const actual = await contents(await read(copy));
  const updated = reader(reply);
  const preview = await wait(
    updated +
      "?.querySelector('.slide-pages select')?.value==='1' && " +
      updated +
      ".querySelector('.slide-canvas')?.innerText.includes(" +
      JSON.stringify(title) +
      ') && ((slide) => { const frame = slide.closest(".chat-scroll").getBoundingClientRect(); ' +
      'const rect = slide.getBoundingClientRect(); return rect.top >= frame.top && rect.bottom <= frame.bottom && rect.width > 0; })(' +
      updated +
      '.querySelector(".slide-canvas"))',
    'presentation_revision_preview'
  );
  const compare = updated + ".closest('.slide-preview').querySelector('.slide-compare')";
  await wait('!!' + compare, 'presentation_source_link');
  await workbench.evaluate(compare + ".querySelector('summary').click()");
  const compared = await wait(
    compare +
      ".querySelector('del')?.innerText===" +
      JSON.stringify(expected[1].paragraphs[0]) +
      ' && ' +
      compare +
      ".querySelector('ins')?.innerText===" +
      JSON.stringify(title) +
      ' && ' +
      compare +
      ".querySelectorAll('li').length===1",
    'presentation_wrong_comparison'
  );
  const receipt = await workbench.evaluate(
    'window.pilotAPI.getInitState().then(({sessions})=>{const messages=sessions.find(s=>s.id===' +
      JSON.stringify(initial.sessionId) +
      ').messages;return messages.length===4 && messages[2].content===' +
      JSON.stringify(prefix + suffix) +
      ' && messages[3].id===' +
      JSON.stringify(reply.replyId) +
      ' && !(messages[3].usage?.totalTokens)})'
  );
  const after = fixture.counts();
  const titleChanged = expected[1].paragraphs[0] !== title;
  expected[1].paragraphs[0] = title;
  return {
    reply,
    evidence: {
      selectedBundled: initial.bundled && initial.status === 'completed',
      singleExport:
        initial.artifacts.length === 1 &&
        initial.calls.length === 1 &&
        initial.calls[0].name === 'export_office_document' &&
        initial.calls[0].status === 'done',
      editablePages:
        actual.length === 6 &&
        actual.every(
          ({ paragraphs }, i) => paragraphs.filter((p) => /\p{L}/u.test(p)).length >= (i ? 3 : 1)
        ) &&
        /盘点/.test(actual.flatMap((page) => page.paragraphs).join('')),
      previewOnRevisedPage: preview === true,
      comparedWithOriginal: compared === true,
      originalPreserved:
        original !== copy && reply.artifacts.length === 1 && bytes.equals(await read(original)),
      onlyTitleChanged: titleChanged && JSON.stringify(actual) === JSON.stringify(expected),
      singleRevision:
        reply.calls.length === 2 &&
        reply.calls.every(
          (c, i) => c.name === 'office_file' && c.status === 'done' && c.action === ['inspect', 'patch'][i]
        ),
      sameChatWithoutInference: receipt === true && !reply.bundled,
      noProviderRequest:
        after.apiRequests === before.apiRequests && after.liveRequests === before.liveRequests
    }
  };
}
module.exports = { verifyPresentation };
