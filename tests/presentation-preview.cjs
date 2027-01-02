const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildSync } = require('esbuild');
const { runTaskWorkbench } = require('./task-inbox-ui.cjs');

module.exports = async function checkSlides(win, root, scratch, copied) {
  const bundle = path.join(scratch, 'slides-ipc.cjs');
  buildSync({
    stdin: {
      contents: [
        "export {registerSessionIpc} from './src/main/ipc/sessionIpc';",
        "export {chatPreview} from './src/main/store/chatPreview';",
        "export {writePresentation} from './src/main/export/presentationExporter';",
        "export {rememberPresentation} from './src/main/office/presentationFiles';",
        "export {patchOfficeFile} from './src/main/office/officeFile';"
      ].join('\n'),
      resolveDir: root,
      loader: 'ts'
    },
    outfile: bundle,
    platform: 'node',
    bundle: true,
    external: ['electron']
  });
  const {
    chatPreview,
    registerSessionIpc,
    writePresentation,
    rememberPresentation,
    patchOfficeFile
  } = require(bundle);
  const file = path.join(scratch, '运营月报.pptx');
  const create = (outputPath, presentationDesign) =>
    writePresentation({
      title: '运营月报',
      markdown: '',
      outputPath,
      presentationDesign,
      exclusive: true,
      series: [
        undefined,
        undefined,
        {
          kind: 'column',
          name: '月度结余',
          labels: ['一月', '二月', '三月', '四月'],
          values: [0, 32, -8, 21],
          format: '0'
        },
        {
          kind: 'line',
          name: '季度走势',
          labels: ['一月', '二月', '三月'],
          values: [0, 0.75, 0],
          format: '0.00%'
        }
      ],
      slides: [
        {
          title: '本月交付情况',
          bullets: ['仓库新到一批钢材', '周一前完成入库复核'],
          notes: '交接时核对批次与仓位。'
        },
        { title: '下月目标', bullets: ['分配验收责任人', '统一入库单格式'] },
        { title: '月度结余', bullets: ['最高 · 二月', '32', '最低 · 三月', '-8'], source: '来源：测试.xlsx' },
        {
          title: '季度走势',
          bullets: ['最高 · 二月', '75.00%', '最低 · 一月 等', '0.00%'],
          source: '来源：测试.xlsx'
        }
      ]
    });
  await create(file);
  const message = {
    id: 'delivered',
    role: 'assistant',
    runStatus: 'completed',
    content: '已交付演示文稿。',
    artifacts: [file],
    createdAt: 2
  };
  const session = {
    id: 'draft',
    title: '运营分析',
    workspaceDir: scratch,
    currentCwd: scratch,
    messages: [message],
    screenActions: [],
    fileDiffs: [],
    createdAt: 1,
    updatedAt: 2
  };
  rememberPresentation(session, message, file);
  assert.equal(message.presentationFiles.length, 1);
  const handlers = {};
  const channel = 'pilot:preview-presentation';
  const wc = win.webContents;
  registerSessionIpc({
    ipc: {
      handle: (name, fn) => {
        if (name === channel) handlers[name] = fn;
      }
    },
    store: { getSession: (id) => (id === session.id ? session : undefined) },
    canManageSessions: (event) => event.sender === wc && event.senderFrame === wc.mainFrame
  });
  const target = { file, sessionId: session.id, messageId: message.id };
  assert.equal((await handlers[channel]({}, target)).ok, false);
  handlers['pilot:chat-file-preview'] = (_, request) => {
    if (request.file !== file || request.sessionId !== session.id || request.messageId !== message.id)
      throw Error('Missing presentation binding');
    return chatPreview(request, message.presentationFiles[0].version.digest);
  };
  const sent = [];
  handlers['pilot:send-prompt'] = (_, input) => {
    sent.push(input.prompt);
    return { ok: true, sessionId: session.id, requestId: input.requestId, executionId: 'slide-edit' };
  };
  handlers['pilot:turn-checkpoint-record'] = () => true;
  handlers['pilot:get-queued-turns'] = () => ({ ok: true, turns: [] });
  const scenario = { sessions: [session], tasks: [], actions: [], handlers };
  const capture = async (name) => {
    if (process.env.INTOVO_PREVIEW_TEST_DIR) {
      const image = await wc.capturePage();
      fs.writeFileSync(path.join(process.env.INTOVO_PREVIEW_TEST_DIR, name + '.png'), image.toPNG());
    }
  };
  await runTaskWorkbench(win, root, scratch, copied, scenario, async ({ js, until, key, send }) => {
    const preview = "el('.slide-preview')";
    const canvas = "el('.slide-preview .slide-canvas')";
    const click = (selector) => js("el('.slide-preview " + selector + "').click()");
    await until('!!' + canvas);
    await until(canvas + ".innerText.includes('运营月报')");
    assert(await js("el('.slide-pages button').disabled"));
    assert.equal(await js(canvas + '.querySelectorAll("span:not([aria-hidden=true])").length'), 1);
    assert(
      await js(
        'Array.from(' +
          canvas +
          '.querySelectorAll("span[aria-hidden=true]")).some(b=>b.style.borderRadius==="50%" && !b.innerText)'
      )
    );
    await capture('cover');
    await click('button[aria-label=下一页]');
    await until(canvas + ".innerText.includes('本月交付情况')");
    await click('.slide-actions button[aria-expanded]');
    await until("el('.slide-notes').textContent.includes('仓位')");
    await capture('body');
    await click('button[aria-label=预览当前页版式]');
    await until("el('.file-view .slide-canvas')?.innerText.includes('本月交付情况')");
    assert(await js("el('.file-pages').innerText.includes('2 / 5')"));
    assert(await js("!!el('.file-view .slide-options button')"));
    await js("el('.file-view [aria-label=关闭预览]').click()");
    await until("!el('.file-view')");
    await click('button[aria-label=放大预览]');
    await until("!!el('dialog.slide-modal[open] .slide-reader')");
    await until("el('dialog.slide-modal .slide-reader').contains(document.activeElement)");
    await key('ArrowRight');
    await until("el('dialog.slide-modal .slide-canvas').innerText.includes('下月目标')");
    await key('ArrowRight');
    const figure = "el('dialog.slide-modal .slide-canvas .slide-chart')";
    await until('!!' + figure);
    assert.match(await js(figure + ".getAttribute('aria-label')"), /柱状图.*一月 0.*二月 32.*三月 -8/);
    assert.deepEqual(
      await js('Array.from(' + figure + ".querySelectorAll('g rect'), r=>r.getAttribute('height')==='0')"),
      [true, false, false, false]
    );
    assert.equal(await js(figure + ".querySelector('g rect').getAttribute('fill')"), '#1847C9');
    if (process.env.INTOVO_PREVIEW_TEST_DIR) {
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      await capture('figure');
    }
    await key('ArrowRight');
    await until(figure + "?.getAttribute('aria-label')?.includes('折线图')");
    assert.equal(await js(figure + ".querySelector('polyline').getAttribute('stroke')"), '#1847C9');
    const below = await js(
      'Array.from(' +
        figure +
        ".querySelectorAll('g circle'), c=>{const t=c.parentElement.querySelector('text');return Number(t.getAttribute('y'))>Number(c.getAttribute('cy'))})"
    );
    assert.deepEqual(below, [true, false, true]);
    await key('ArrowLeft');
    await until(figure + "?.getAttribute('aria-label')?.includes('柱状图')");
    await key('ArrowLeft');
    await until("el('dialog.slide-modal .slide-canvas').innerText.includes('下月目标')");
    await key('Escape');
    await until("!el('dialog.slide-modal[open]')");
    await js("el('.slide-reader').focus()");
    await key('ArrowLeft');
    await until(canvas + ".innerText.includes('本月交付情况')");
    win.setContentSize(390, 744);
    await until('window.innerWidth===390');
    await js(preview + ".scrollIntoView({block:'center'})");
    await until(preview + '.getBoundingClientRect().right<=innerWidth');
    assert(await js("el('.slide-tools').scrollWidth<=el('.slide-tools').clientWidth"));
    await capture('narrow');
    await click('.slide-actions button:last-child');
    await until(
      "document.activeElement===el('.composer-textarea') && el('.composer-textarea').value==='修改《运营月报.pptx》第 2 页，这里保留未发送草稿'"
    );
    for (const args of [
      { ...target, messageId: 'wrong' },
      { ...target, sessionId: 'wrong' },
      { ...target, file: bundle }
    ]) {
      assert.equal(
        await js('window.pilotAPI.previewPresentation(' + JSON.stringify(args) + ').then(r=>r.ok)'),
        false
      );
    }
    // Follow a user submission from an earlier page, including a late preview resize.
    // Keep the slide taller than the viewport even with the compact composer.
    win.setContentSize(390, 540);
    await until(
      "window.innerHeight===540 && el('.chat-scroll').scrollHeight>el('.chat-scroll').clientHeight+12"
    );
    const chat = "el('.chat-scroll')";
    // Let layout and the ResizeObserver settle before simulating a user scroll.
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    await js(chat + ".dispatchEvent(new WheelEvent('wheel',{bubbles:true,deltaY:-500}))");
    await js(chat + '.scrollTop=0');
    await until("!!el('.chat-jump')");
    await key('Enter');
    await until("el('.composer-textarea').value===''");
    assert.deepEqual(sent, ['修改《运营月报.pptx》第 2 页，这里保留未发送草稿']);
    const copy = path.join(scratch, '运营月报-修订.pptx');
    await patchOfficeFile(file, copy, [
      { slide: 2, paragraph: 1, from: '本月交付情况', to: '最新进度与交接安排' }
    ]);
    const revision = {
      ...message,
      id: 'revision',
      executionId: 'slide-edit',
      createdAt: 4,
      content: '已保留原稿。',
      presentationFiles: undefined,
      artifacts: [copy]
    };
    rememberPresentation(session, revision, copy, 2, false, message.presentationFiles[0]);
    assert.equal(revision.presentationFiles[0].revisedFrom.messageId, message.id);
    session.messages.push(
      { id: 'question', role: 'user', executionId: 'slide-edit', content: sent[0], createdAt: 3 },
      revision
    );
    session.updatedAt = 4;
    send('session-updated', session);
    await until("el('[data-message-id=revision] .slide-pages select')?.value==='1'");
    await until(chat + '.scrollHeight-' + chat + '.scrollTop-' + chat + '.clientHeight<=12');
    // Chromium can clamp scrollTop as the composer collapses, then deliver the
    // scroll event after a new progress row has already increased scrollHeight.
    const clamped = await js(`(() => {
      const view = ${chat};
      const start = view.scrollTop;
      view.style.height = (view.clientHeight + 24) + 'px';
      const offset = start - view.scrollTop;
      view.style.paddingBottom = (parseFloat(getComputedStyle(view).paddingBottom) + 67) + 'px';
      return offset;
    })()`);
    assert(Math.abs(clamped - 24) <= 1, 'The browser moved the viewport to its shorter scroll range');
    const settleScroll = () =>
      js('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
    await settleScroll();
    const atBottom = chat + '.scrollHeight-' + chat + '.scrollTop-' + chat + '.clientHeight<=12';
    assert(await js(atBottom), 'Composer resize and new output in the same frame should keep following');
    await js(chat + ".style.removeProperty('padding-bottom');" + chat + ".style.removeProperty('height')");
    await settleScroll();
    assert(await js(atBottom), 'Follow through a return to the original composer height');
    // Two rapid layout changes can restore the initial height before the pending
    // scroll event is dispatched. The previous clamped position is still stale.
    await js(`(() => {
      const view = ${chat};
      view.style.height = (view.clientHeight + 21) + 'px';
      const requested = view.scrollTop;
      view.style.paddingBottom = (parseFloat(getComputedStyle(view).paddingBottom) + 67) + 'px';
      view.style.removeProperty('height');
      return requested;
    })()`);
    await settleScroll();
    assert(await js(atBottom), 'Coalesced resize events must keep the new revision in view');
    await js(chat + ".style.removeProperty('padding-bottom')");
    await settleScroll();
    win.setContentSize(1180, 732);
    await until('window.innerWidth===1180');
    await settleScroll();
    const visiblePage = `(() => {
      const frame = ${chat}.getBoundingClientRect();
      const page = el('[data-message-id=revision] .slide-canvas').getBoundingClientRect();
      return page.top >= frame.top && page.bottom <= frame.bottom && page.width > 0;
    })()`;
    assert(await js(visiblePage), 'The delivered slide must be visible, including its title');
    win.setContentSize(390, 744);
    await until('window.innerWidth===390');
    await settleScroll();

    await js(chat + '.scrollTop=0');
    await until("!!el('.chat-jump')");
    session.updatedAt++;
    revision.content += ' 备注已保留。';
    send('session-updated', session);
    await until("el('[data-message-id=revision]').innerText.includes('备注已保留')");
    await js('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
    assert.equal(await js(chat + '.scrollTop'), 0);
    const compare = "el('[data-message-id=revision] .slide-compare')";
    await js(compare + ".scrollIntoView({block:'center'});" + compare + ".querySelector('summary').focus()");
    await key('Enter');
    await until(compare + ".querySelector('ins')?.innerText==='最新进度与交接安排'");
    assert.equal(await js(compare + ".querySelector('del').innerText"), '本月交付情况');
    assert.equal(await js(compare + ".querySelectorAll('li').length"), 1);
    assert(await js(compare + '.scrollWidth<=' + compare + '.clientWidth'));
    await capture('review');
    await key('Enter');
    await until('!' + compare + '.open');
    const designCopy = path.join(scratch, '运营月报-极简.pptx');
    await create(designCopy, 'minimal');
    const design = {
      ...revision,
      id: 'design',
      executionId: 'design-edit',
      createdAt: 6,
      presentationFiles: undefined,
      artifacts: [designCopy]
    };
    rememberPresentation(
      session,
      design,
      designCopy,
      1,
      false,
      message.presentationFiles[0],
      undefined,
      [1, 2, 3, 4, 5],
      'minimal'
    );
    session.messages.push(
      {
        id: 'design-question',
        role: 'user',
        executionId: 'design-edit',
        content: '换成白底极简风',
        createdAt: 5
      },
      design
    );
    session.updatedAt++;
    send('session-updated', session);
    const toggle = "el('[data-message-id=design] .slide-layout-toggle')";
    const pair = "el('[data-message-id=design] .slide-layout-pair')";
    await until('!!' + toggle);
    await js(toggle + '.focus()');
    await key('Enter');
    await until('!!' + pair + ' && ' + toggle + ".getAttribute('aria-pressed')==='true'");
    await key('ArrowRight');
    await until(pair + ".innerText.includes('第 2 页')");
    await js(pair + ".scrollIntoView({block:'center'})");
    const visible = `(() => {
      const root = ${pair}.closest('.slide-reader');
      const [a,b] = Array.from(${pair}.querySelectorAll('.slide-canvas'),node=>node.getBoundingClientRect());
      const view = root.getBoundingClientRect();
      return root.scrollWidth <= root.clientWidth + 1 && a.width>0 && b.width>0 &&
        Math.abs(a.top-b.top)<1 && a.right<b.left && a.left>=view.left && b.right<=view.right &&
        a.top>=view.top && a.bottom<=view.bottom;
    })()`;
    assert(await js(visible), 'Side-by-side comparison must fit a narrow window');
    await capture('design-narrow');
    win.setContentSize(980, 740);
    await until('window.innerWidth===980');
    await until(visible);
    await js(pair + ".scrollIntoView({block:'center'})");
    await capture('design-wide');
    await js(toggle + '.focus()');
    await key('Enter');
    await until('!' + pair);
    fs.renameSync(file, file + '.old');
    fs.copyFileSync(file + '.old', file);
    assert.equal(
      await js('window.pilotAPI.previewPresentation(' + JSON.stringify(target) + ').then(r=>r.ok)'),
      false
    );
    await key('Enter');
    await until("el('[data-message-id=design] .slide-layout-comparison')?.innerText.includes('不可用')");
    assert(!(await js('!!' + pair)));
    await js(compare + ".querySelector('summary').focus()");
    await key('Enter');
    await until(compare + ".innerText.includes('不可用')");
    assert.equal(await js(compare + ".querySelectorAll('del,ins').length"), 0);
    // A verified table answer opens its actual cell, including with only a keyboard.
    const tablePath = path.join(scratch, '交付分工.pptx');
    await writePresentation({
      title: '交付分工',
      markdown: '',
      outputPath: tablePath,
      exclusive: true,
      slides: [
        {
          title: '执行安排',
          bullets: [
            '区域：北区；负责人：陈佳；截止日期：9 月 2 日；预算：8 万元',
            '区域：南区；负责人：周琪；截止日期：9 月 5 日；预算：12 万元',
            '区域：西区；负责人：王芳；截止日期：9 月 8 日；预算：6 万元'
          ],
          table: [
            ['区域', '负责人', '截止日期', '预算'],
            ['北区', '陈佳', '9 月 2 日', '8 万元'],
            ['南区', '周琪', '9 月 5 日', '12 万元'],
            ['西区', '王芳', '9 月 8 日', '6 万元']
          ]
        }
      ]
    });
    const table = {
      ...message,
      id: 'table',
      content: '已生成分工表。',
      createdAt: 10,
      artifacts: [tablePath],
      presentationFiles: undefined
    };
    rememberPresentation(session, table, tablePath);
    session.messages.push(
      table,
      { role: 'user', id: 'lookup', content: '南区的负责人是谁？', createdAt: 11 },
      {
        role: 'assistant',
        id: 'evidence',
        content: '南区的负责人是周琪。',
        runStatus: 'answered',
        createdAt: 12,
        chartEvidence: {
          messageId: table.id,
          digest: table.presentationFiles[0].version.digest,
          pages: [2],
          table: {
            matches: [{ page: 2, table: 1, range: 'B3' }]
          }
        }
      }
    );
    session.updatedAt = 12;
    send('session-updated', session);
    const proof = "el('[data-message-id=evidence] .slide-evidence')";
    const button = proof + ".querySelector('[aria-label=查看表格原文] button')";
    await until(proof + "?.innerText.includes('B3')");
    await js(button + ".scrollIntoView({block:'center'});" + button + '.focus()');
    await key('Enter');
    const marked = proof + ".querySelector('[data-matched] button')";
    await until(marked + "?.innerText==='周琪'");
    assert.equal(await js(marked + '.dataset.slideCell'), '1:B3');
    assert.equal(await js(proof + ".querySelectorAll('[data-matched]').length"), 1);
    await js(marked + '.focus()');
    await key('ArrowLeft');
    await until("document.activeElement?.dataset.slideCell==='1:A3'");
    await key('ArrowRight');
    await until('document.activeElement===' + marked);
    await key('Enter');
    await until(
      "document.activeElement === el('.composer-textarea') && el('.composer-textarea').value.startsWith('修改《交付分工.pptx》第 2 页，第 1 张表 B3 改为')"
    );
    const switchView = proof + ".querySelector('.slide-actions button[aria-pressed]')";
    await js(switchView + '.click()');
    await until('!!' + proof + ".querySelector('.slide-canvas')");
    await js(switchView + '.click()');
    await until(marked + "?.innerText==='周琪'");
    await capture('table-reference');
    session.messages.push(
      { role: 'user', id: 'sum', content: '预算合计是多少？', createdAt: 13 },
      {
        role: 'assistant',
        id: 'total',
        content: '预算合计为 26 万元。',
        runStatus: 'answered',
        createdAt: 14,
        chartEvidence: {
          messageId: table.id,
          digest: table.presentationFiles[0].version.digest,
          pages: [2],
          table: { matches: ['D2', 'D3', 'D4'].map((range) => ({ page: 2, table: 1, range })) }
        }
      }
    );
    session.updatedAt = 14;
    send('session-updated', session);
    const calculation = "el('[data-message-id=total] .slide-evidence')";
    await until(calculation + "?.innerText.includes('D2:D4')");
    await js(calculation + ".querySelector('[aria-label=查看表格原文] button').focus()");
    await key('Enter');
    const amounts = calculation + ".querySelectorAll('[data-matched] button')";
    await until(amounts + '.length===3');
    assert.deepEqual(await js('Array.from(' + amounts + ', b => b.innerText)'), [
      '8 万元',
      '12 万元',
      '6 万元'
    ]);
    await capture('table-calculation');
    win.setSize(980, 740);
  });
  console.log(
    'PASS PowerPoint preview binds the delivered version, exposes editable text and notes, and retains drafts'
  );
};
