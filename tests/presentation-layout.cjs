const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

const pages = [
  [
    '先确定要保护的资料',
    '原始照片和编辑副本需要分开存放。',
    '先按项目整理原片，保留拍摄时间和作者。',
    '列出不能重新拍摄的素材，优先制作副本。'
  ],
  [
    '本地与云端的区别',
    '本地硬盘可以离线恢复，设备损坏时需要异地副本。',
    '云端便于异地协作，恢复大文件时依赖网络。'
  ],
  [
    '恢复演练流程',
    '先在独立文件夹选一组照片。',
    '再从备份还原文件并核对原片。',
    '最后用编辑器打开副本，确认色彩和图层完整。'
  ],
  ['交付前的检查清单', '逐个确认原始文件可打开。', '核对交付目录中的文件总数。', '向接收人确认共享权限。'],
  ['下一步行动', '将恢复结果写进交接记录。', '标出失败的文件并安排重试。', '由接收人用另一台设备核对副本。']
];
const notes = [
  '请大家指出不可替代的原始素材。',
  '请听众举一个断网时需要恢复的例子。',
  '用一个测试目录现场演示。',
  '让接收人试着下载一张照片。',
  '把确认记录交给下一位负责人。'
];
const prompt = '为摄影师做一份 6 页的照片备份培训 PPT，说明备份方式、恢复流程和交付检查，附演讲者备注。';
const draft = (items = pages) =>
  [
    '# 照片备份与恢复',
    ...items.flatMap(([title, ...body], i) => ['## ' + title, ...body.map((s) => '- ' + s), '> ' + notes[i]])
  ].join('\n');

module.exports = ({
  test,
  scratch,
  orchestrate,
  exactPresentationPages,
  presentationBrief,
  presentationRequest,
  presentationFollowUp,
  readPresentation
}) => {
  const folder = () => fs.mkdtempSync(path.join(scratch, 'composition-'));
  test('6. targeted draft review batches duplicate pages and thin content without touching earlier material', async ({
    browser
  }) => {
    const first = pages.map((row) => [...row]);
    first[2] = [first[2][0], ...pages[0].slice(1).reverse()];
    first[4] = [first[4][0], first[4][1], '做。'];
    const task = orchestrate(
      browser,
      [
        draft(first),
        (messages) => {
          const job = messages.at(-1).content;
          assert.match(job, /只重写第 4 页.*与第 2 页的正文重复.*第 6 页.*过短/su);
          const parts = draft().split(/(?=^## )/mu);
          return parts[5] + '\n' + parts[3];
        }
      ],
      { workspace: folder() }
    );
    const result = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const [file] = result.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.deepEqual(
      slides.slice(1).map((page) => page.paragraphs.slice(0, -1)),
      pages
    );
  });
  test('6. live page progress discards stale streams and starts over after interruption', async ({
    browser
  }) => {
    const events = [];
    let late;
    const task = orchestrate(
      browser,
      [
        (_messages, _tools, delta) => {
          late = delta;
          delta('# 被打断的草稿\n## 不应发布\n');
          throw Object.assign(new Error('stream lost'), { streamInterrupted: true });
        },
        (_messages, _tools, delta) => {
          late('## 上次输出仍在回调\n');
          delta('# 新封面\n');
          return draft();
        }
      ],
      { workspace: folder(), onPresenceChange: (state) => events.push(state.statusText) }
    );
    const result = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const count = events.length;
    late('## 过期进度\n');
    assert.equal(events.length, count);
    assert(!events.some((text) => text.includes('第 3/6 页')));
    assert(events.some((text) => text.includes('第 1/6 页')));
    assert.equal(result.artifacts.length, 1);
  });
  test('6. targeted draft only repairs the page with a deadline and preserves user cadence across other topics', async ({
    browser
  }) => {
    for (const specified of [false, true]) {
      const workspace = folder();
      const content = draft()
        .replace(pages[4][0], '每周复盘机制')
        .replace(pages[1][1], '连续工作 45 分钟后核对恢复效果。');
      const task = orchestrate(
        browser,
        [
          content,
          (messages) => {
            assert.match(messages.at(-1).content, /只重写第 3 页.+时限/u);
            assert.doesNotMatch(messages.at(-1).content, /完整文稿|复盘机制/u);
            return draft().split(/(?=^## )/mu)[2];
          }
        ],
        { workspace }
      );
      const result = (
        await task.run('auto', '给摄影师做 6 页照片备份培训 PPT。' + (specified ? '需要每周复盘。' : ''))
      ).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const [file] = result.artifacts;
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      assert.equal(slides[5].paragraphs[0], specified ? '每周复盘机制' : '复盘机制');
      assert(slides[2].paragraphs.includes(pages[1][1]));
      assert(!JSON.stringify(slides).includes('45 分钟'));
    }
  });
  test('6. live page progress follows real split stream headings before export without publishing draft text', async ({
    browser
  }) => {
    const workspace = folder();
    const events = [];
    let beforeFinish;
    const task = orchestrate(
      browser,
      [
        (_messages, _tools, delta) => {
          for (const piece of [
            '#',
            ' 私密封面\r',
            '\n#',
            '# 私密正文',
            '\n- 内容\n> 备注\n##',
            ' 后续\r\n',
            '- 事项\n### 其他\n# 错误封面\n'
          ])
            delta(piece);
          beforeFinish = events.slice();
          assert.deepEqual(fs.readdirSync(workspace), []);
          return draft();
        }
      ],
      { workspace, onPresenceChange: (s) => events.push(s.statusText) }
    );
    const result = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert(
      beforeFinish.some((s) => s.includes('第 2/6 页')),
      JSON.stringify(beforeFinish)
    );
    assert(beforeFinish.some((s) => s.includes('第 3/6 页')));
    assert(!beforeFinish.some((s) => s.includes('第 4/6 页')));
    assert(!events.some((s) => /私密|错误封面|后续/.test(s)));
    assert(!JSON.stringify(result).includes('私密'));
  });
  test('6. targeted draft repairs collect unrelated deadline and frequency errors and preserve accepted pages', async ({
    browser
  }) => {
    const workspace = folder();
    const invalid = draft()
      .replace(pages[1][1], '提前一周准备云端恢复测试。')
      .replace(pages[3][1], '每周执行一次资料核验。');
    const events = [];
    let request;
    const task = orchestrate(
      browser,
      [
        invalid,
        (messages) => {
          request = messages.at(-1).content;
          assert.deepEqual(fs.readdirSync(workspace), []);
          return draft()
            .replace(pages[0][1], '无关改动不应进入演示文稿。')
            .replace(notes[2], '错误备注不应覆盖原稿。');
        }
      ],
      { workspace, onPresenceChange: (s) => events.push(s.statusText) }
    );
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.match(request, /只重写第 3 页.*时限.*第 5 页.*频率/su);
    assert.doesNotMatch(request, /重新输出完整|提前一周|每周执行|交接记录/u);
    assert(
      events.some((s) => s.includes('修订第 3、5 页')),
      JSON.stringify(events)
    );
    const [file] = reply.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    for (const [i, lines] of pages.entries()) {
      assert.deepEqual(slides[i + 1].paragraphs, [...lines, String(i + 2).padStart(2, '0')]);
      assert.equal(slides[i + 1].notes, notes[i]);
    }
  });
  const scripts = [
    '大家好，今天我们来聊聊照片备份与恢复。假如拍摄结束发现硬盘出了问题，我们还能找回哪些照片？',
    '先看看哪些原始照片没法重拍。这些素材最值得优先保留副本，编辑时也要和原片分开存放。',
    '断网时，我们仍然可以用本地硬盘恢复照片，要是设备本身坏了，就需要用到异地副本了。',
    '接下来我们试着还原一组照片。请在独立文件夹里操作，打开副本核对色彩和图层是否完整。',
    '交付之前，我们先确认文件能正常打开。请大家再和接收人一起核对交付目录和共享权限。'
  ];
  const numbered = (n) => '第 ' + n + ' 页：' + scripts[n - 1];
  const attachNotes = async (task, input, prompt) =>
    (
      await task.orchestrator.sendMessage({
        sessionId: task.session.id,
        mode: 'auto',
        attachments: [input],
        prompt
      })
    ).messages.at(-1);
  test('6. follow-up narration patches only the selected note in an external deck with charts and media', async ({
    browser
  }) => {
    const source = await require('./attached-presentation.cjs').authoredDeck();
    const file = path.join(folder(), '进度简报.pptx');
    fs.writeFileSync(file, source);
    const script = '请看区域交付进度，目前华东区域处于试运行阶段。我们可以对照两组的数量与表格检查进度。';
    const task = orchestrate(
      browser,
      [
        (messages, tools) => {
          const request = messages.at(-1).content;
          assert.equal(tools.length, 0);
          assert.match(request, /第 2 页「区域交付进度」/);
          assert.match(request, /一组 55、二组 32/);
          assert.doesNotMatch(request, /第 2 页备注|后续安排/);
          return '第 2 页：' + script;
        }
      ],
      { workspace: folder() }
    );
    const done = await attachNotes(task, file, '附件 PPT 第 2 页加一段演讲稿，保留原有备注。');
    assert.equal(done.runStatus, 'completed', done.content);
    const [out] = done.artifacts;
    const copy = fs.readFileSync(out);
    const slides = (await readPresentation(out, copy)).slides;
    assert.equal(slides[1].notes, script + '\n第 2 页备注 · 原有数据保持不变');
    const a = await JSZip.loadAsync(source);
    const b = await JSZip.loadAsync(copy, { checkCRC32: true });
    for (const [name, entry] of Object.entries(a.files)) {
      if (entry.dir || name === 'ppt/notesSlides/notesSlide2.xml') continue;
      assert.deepEqual(await b.file(name).async('nodebuffer'), await entry.async('nodebuffer'), name);
    }
    assert.deepEqual(fs.readFileSync(file), source);
  });
  test('6. follow-up narration creates a missing notes master and reciprocal links without changing other pages', async ({
    browser
  }) => {
    const original = await require('./attached-presentation.cjs').authoredDeck();
    const file = path.join(folder(), '没有备注.pptx');
    const pkg = await JSZip.loadAsync(original);
    pkg.remove('ppt/notesSlides');
    pkg.remove('ppt/notesMasters');
    for (const name of [
      '[Content_Types].xml',
      'ppt/presentation.xml',
      'ppt/_rels/presentation.xml.rels',
      ...[1, 2, 3].map((n) => 'ppt/slides/_rels/slide' + n + '.xml.rels')
    ]) {
      const xml = await pkg.file(name).async('string');
      pkg.file(
        name,
        xml
          .replace(/<p:notesMasterIdLst>[\s\S]*?<\/p:notesMasterIdLst>/gu, '')
          .replace(/<(?:Override|Relationship)\s[^>]*notes(?:Slide|Master)[^>]*\/>/gu, '')
      );
    }
    fs.writeFileSync(file, await pkg.generateAsync({ type: 'nodebuffer' }));
    const task = orchestrate(browser, [], { workspace: folder() });
    const done = await attachNotes(task, file, '附件 PPT 第2页添加备注「核对数字后请同事提问。」');
    assert.equal(done.runStatus, 'completed', done.content);
    const [out] = done.artifacts;
    const copy = fs.readFileSync(out);
    const slides = (await readPresentation(out, copy)).slides;
    assert.deepEqual(
      slides.map((s) => s.notes),
      ['', '核对数字后请同事提问。', '']
    );
    const zip = await JSZip.loadAsync(copy);
    assert(zip.file('ppt/notesMasters/notesMaster1.xml'));
    assert.match(
      await zip.file('ppt/_rels/presentation.xml.rels').async('string'),
      /notesMasters\/notesMaster1.xml/
    );
    assert.match(await zip.file('ppt/presentation.xml').async('string'), /notesMasterIdLst/);
    assert.match(
      await zip.file('ppt/notesSlides/_rels/notesSlide2.xml.rels').async('string'),
      /slides\/slide2.xml/
    );
    assert(!zip.file('ppt/notesSlides/notesSlide1.xml'));
  });
  test('6. follow-up narration follows a moved cover and guards a swapped notes relationship', async ({
    browser
  }) => {
    const task = orchestrate(browser, [draft(pages.slice(0, 4))], { workspace: folder() });
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const first = await run('做一份5页的照片备份PPT。');
    const moved = await run('把第 1 页移到第 5 页。');
    assert.equal(moved.runStatus, 'completed', moved.content);
    const done = await run('给封面加一句备注「大家好，欢迎参加照片备份分享会。」');
    assert.equal(done.runStatus, 'completed', done.content);
    const [out] = done.artifacts;
    const copy = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      copy.slides.map((s) => s.notes),
      [...notes.slice(0, 4), '大家好，欢迎参加照片备份分享会。']
    );
    assert.equal(done.presentationFiles[0].slide, 5);
    const bad = await JSZip.loadAsync(fs.readFileSync(first.artifacts[0]));
    const part = 'ppt/notesSlides/_rels/notesSlide2.xml.rels';
    bad.file(part, (await bad.file(part).async('string')).replace('slides/slide2.xml', 'slides/slide3.xml'));
    const input = path.join(folder(), '错误备注.pptx');
    fs.writeFileSync(input, await bad.generateAsync({ type: 'nodebuffer' }));
    const other = orchestrate(browser, [], { workspace: folder() });
    const rejected = await attachNotes(other, input, '附件 PPT 第2页添加备注「核对数字。」');
    assert.notEqual(rejected.runStatus, 'completed');
    assert(!rejected.artifacts?.length);
    assert.match(rejected.content, /对应关系/);
  });
  test('6. follow-up narration binds to the delivered deck across reload and keeps every original hint', async ({
    browser
  }) => {
    const workspace = folder();
    const original = orchestrate(browser, [draft(pages.slice(0, 4))], { workspace });
    const first = (await original.run('auto', '给摄影师做一份5页的照片备份培训PPT。')).messages.at(-1);
    const [file] = first.artifacts;
    const bytes = fs.readFileSync(file);
    const task = orchestrate(
      browser,
      [
        (messages, tools) => {
          assert.equal(tools.length, 0);
          const request = messages.at(-1).content;
          assert.match(request, /第 1 页「照片备份与恢复」开场白/);
          assert.match(request, /第 5 页「交付前的检查清单」/);
          for (const hint of notes) assert(!request.includes(hint));
          return [5, 4, 3, 2, 1].map(numbered).join('\n');
        }
      ],
      { workspace, session: JSON.parse(JSON.stringify(original.session)) }
    );
    const done = (
      await task.run(
        'auto',
        '给刚才的 PPT 每页都补一段能直接读的讲稿，封面也要有开场白，保留原有备注和正文。'
      )
    ).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.deepEqual(
      done.toolCalls.map((c) => c.args.action),
      ['inspect', 'patch']
    );
    assert.equal(done.toolCalls[0].args.path, file);
    assert.deepEqual(done.toolCalls[1].args.edits, [{ addNotes: [1, 2, 3, 4, 5] }]);
    assert.deepEqual(fs.readFileSync(file), bytes);
    const [out] = done.artifacts;
    assert.notEqual(out, file);
    const edited = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      edited.slides.map((s) => s.notes),
      scripts.map((s, i) => (i ? s + '\n' + notes[i - 1] : s))
    );
    const copied = fs.readFileSync(out);
    const exact = (await task.run('auto', '给第3页加一句备注「确认 A & B < C，再继续。」')).messages.at(-1);
    assert.equal(exact.runStatus, 'completed', exact.content);
    assert.deepEqual(fs.readFileSync(out), copied);
    const result = await readPresentation(exact.artifacts[0], fs.readFileSync(exact.artifacts[0]));
    assert.deepEqual(
      result.slides.map((s) => s.notes),
      edited.slides.map((s, i) => (i === 2 ? '确认 A & B < C，再继续。\n' : '') + s.notes)
    );
    assert.equal(exact.usage?.totalTokens ?? 0, 0);
    assert.equal(exact.presentationFiles[0].slide, 3);
  });
  test('6. follow-up narration excludes mixed instructions, missing attachments and invented experience', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(
      browser,
      [
        draft(pages.slice(0, 4)),
        '第 3 页：我参加了公司专门的照片恢复培训，体验了本地硬盘恢复。设备损坏时需要异地副本才能完整找回文件。',
        numbered(3)
      ],
      { workspace }
    );
    const original = await task.run('auto', '做一份5页的照片备份PPT。');
    const [file] = original.messages.at(-1).artifacts;
    for (const prompt of [
      '给每页补讲稿并发送给客户',
      '给第 3 页加讲稿，同时删掉封面',
      '怎么给每页加讲稿？',
      '写一份讲稿'
    ]) {
      assert.equal(presentationFollowUp(original, prompt), undefined, prompt);
    }
    assert.match(presentationFollowUp(original, '给附件PPT每页加讲稿').error, /附上/);
    const done = (
      await task.run('auto', '修改《' + path.basename(file) + '》第 3 页，补写一段讲稿。')
    ).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    const [out] = done.artifacts;
    const edited = await readPresentation(out, fs.readFileSync(out));
    assert.equal(edited.slides[2].notes.split('\n')[0], scripts[2]);
  });
  test('6. follow-up narration rejects a changed source after inference', async ({ browser }) => {
    const workspace = folder();
    let file;
    const task = orchestrate(
      browser,
      [
        draft(pages.slice(0, 4)),
        (messages) => {
          const request = messages.at(-1).content;
          assert.match(request, /第 3 页「本地与云端的区别」/);
          assert.doesNotMatch(request, /第 [1245] 页|交付前的检查清单/);
          fs.appendFileSync(file, 'changed');
          return numbered(3);
        }
      ],
      { workspace }
    );
    const done = (await task.run('auto', '做一份5页的照片备份PPT。')).messages.at(-1);
    [file] = done.artifacts;
    const failed = (await task.run('auto', '请只给第 3 页加一段讲稿，其他页保持不变。')).messages.at(-1);
    assert.notEqual(failed.runStatus, 'completed');
    assert(!failed.artifacts?.length);
    assert(fs.readFileSync(file).subarray(-7).equals(Buffer.from('changed')), failed.content);
    assert.equal(fs.readdirSync(workspace).filter((n) => n.endsWith('.pptx')).length, 1);
  });
  test('6. follow-up narration keeps the requested period and never turns a single week into a multi-week plan', async ({
    browser
  }) => {
    const text = draft(pages.slice(0, 4)).replace('先确定要保护的资料', '第一周目标');
    const job = orchestrate(
      browser,
      [
        text.replace('本地与云端的区别', '第二周重点'),
        (messages) => {
          assert.match(messages.at(-1).content, /只讲用户指定的第一周/);
          return text;
        }
      ],
      { workspace: folder() }
    );
    const done = (await job.run('auto', '帮我做 5 页 PPT，介绍第一周怎样备份照片。')).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.doesNotMatch(JSON.stringify(done.toolCalls), /第二周重点/);
    const multiple = orchestrate(browser, [text.replace('本地与云端的区别', '第二周重点')], {
      workspace: folder()
    });
    const multi = (await multiple.run('auto', '做5页照片备份PPT，讲第一周到第二周的计划。')).messages.at(-1);
    assert.equal(multi.runStatus, 'completed', multi.content);
  });
  test('6. speaker scripts follow the checked order and repair only missing, unsafe or ambiguous pages', async ({
    browser
  }) => {
    const statuses = [];
    const task = orchestrate(
      browser,
      [
        (messages, tools) => {
          assert.equal(tools.length, 0);
          assert.match(messages.at(-1).content, /正文限 4 个小节/);
          assert.doesNotMatch(messages.at(-1).content, /开场白|演讲稿/);
          return draft(pages.slice(0, 4));
        },
        (messages, tools, delta) => {
          assert.equal(tools.length, 0);
          assert.match(messages.at(-1).content, /第 1 页「照片备份与恢复」开场白/);
          delta('第 99 页：未知内容\n第 ');
          delta('4 页：临时文字\n第 4 页：重复\n');
          return [numbered(4), numbered(2), numbered(5), numbered(5), numbered(3) + '可节省80%。'].join('\n');
        },
        (messages, tools) => {
          assert.equal(tools.length, 0);
          assert.deepEqual(messages.at(-1).content.match(/第 \d+ 页/gu), ['第 1 页', '第 3 页', '第 5 页']);
          return [numbered(5), numbered(3), numbered(1), '第 2 页：错误覆盖'].join('\n');
        }
      ],
      { workspace: folder(), onPresenceChange: (state) => statuses.push(state.statusText) }
    );
    const done = (
      await task.run(
        'auto',
        '做一份5页PPT，讲如何备份和恢复照片。每页都写一段上台能直接读的演讲稿，封面也要有开场白。'
      )
    ).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.equal(statuses.filter((text) => text === '正在撰写第 4 页讲稿…').length, 1);
    assert(!statuses.some((text) => /第 99 页|临时文字|未知内容/u.test(text)));
    assert.deepEqual(
      done.toolCalls.map((c) => c.name),
      ['export_office_document']
    );
    const [out] = done.artifacts;
    const file = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      file.slides.map((s) => s.notes),
      scripts
    );
    assert.deepEqual(
      file.slides.slice(1).map((s) => s.paragraphs.slice(0, -1)),
      pages.slice(0, 4)
    );
    assert(!file.slides.some((s) => s.paragraphs.join('').includes('大家好')));
  });
  test('6. speaker scripts survive topic clarification and never substitute hints or the wrong slide', async ({
    browser
  }) => {
    for (const good of [false, true]) {
      const workspace = folder();
      const task = orchestrate(
        browser,
        [
          draft(pages.slice(0, 4)),
          [numbered(1), numbered(2), numbered(3), numbered(4), '第 5 页：' + notes[3]].join('\n'),
          good ? numbered(5) : '第 5 页：' + scripts[1]
        ],
        { workspace }
      );
      const first = (await task.run('auto', '写一份5页PPT，每页都需要讲稿，放在演讲者备注里。')).messages.at(
        -1
      );
      assert.equal(first.runStatus, 'answered', first.content);
      const done = (await task.run('auto', '照片备份与恢复')).messages.at(-1);
      if (good) {
        assert.equal(done.runStatus, 'completed', done.content);
        const [out] = done.artifacts;
        const file = await readPresentation(out, fs.readFileSync(out));
        assert.deepEqual(
          file.slides.map((s) => s.notes),
          scripts
        );
      } else {
        assert.notEqual(done.runStatus, 'completed');
        assert.match(done.content, /第 5 页讲稿/);
        assert.equal(fs.readdirSync(workspace).filter((file) => file.endsWith('.pptx')).length, 0);
      }
    }
  });
  test('6. speaker script topics and ordinary notes do not trigger a second writer', async ({ browser }) => {
    const task = orchestrate(browser, [draft()], { workspace: folder() });
    const done = (
      await task.run('auto', '做一份6页的PPT，主题是「如何写演讲稿」，附演讲者备注。')
    ).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.equal(done.toolCalls[0].args.coverNotes, undefined);
    assert.deepEqual(
      done.toolCalls[0].args.slides.map((s) => s.notes),
      notes
    );
  });
  test('6. speaker scripts and slides reject invented recording and recurring obligations', async ({
    browser
  }) => {
    const task = orchestrate(
      browser,
      [
        draft(pages.slice(0, 4)).replace(pages[0][3], '事后复盘录音，检查遗漏的需求。'),
        [
          '第 1 页：' + scripts[0] + '每周汇总风险。',
          numbered(2),
          numbered(3),
          '第 4 页：' + scripts[3] + '记得调取客户录音。',
          numbered(5) + '预计耗时五分钟。'
        ].join('\n'),
        (messages) => {
          assert.deepEqual(messages.at(-1).content.match(/第 \d+ 页/gu), ['第 1 页', '第 4 页', '第 5 页']);
          return [numbered(1), numbered(4), numbered(5)].join('\n');
        }
      ],
      { workspace: folder() }
    );
    const done = (await task.run('auto', '请制作5页照片备份培训PPT附讲稿')).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    const [out] = done.artifacts;
    const file = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      file.slides.map((s) => s.notes),
      scripts
    );
    assert.doesNotMatch(file.slides.flatMap((s) => s.paragraphs).join(''), /录音/);
  });
  test('6. presentation claims in an expanded speaker script trigger a retry only for its own page', async ({
    browser
  }) => {
    const task = orchestrate(
      browser,
      [
        draft(pages.slice(0, 4)),
        [
          numbered(1),
          numbered(2) + '研究表明每个备份方案都能彻底消除误删。',
          numbered(3),
          numbered(4),
          numbered(5)
        ].join('\n'),
        (messages, tools) => {
          assert.deepEqual(tools, []);
          assert.deepEqual(messages.at(-1).content.match(/第 \d+ 页/gu), ['第 2 页']);
          return numbered(2);
        }
      ],
      { workspace: folder() }
    );
    const answer = (await task.run('auto', '请制作5页照片备份培训PPT附讲稿')).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    const [file] = answer.artifacts;
    const actual = await readPresentation(file, fs.readFileSync(file));
    assert.deepEqual(
      actual.slides.map((s) => s.notes),
      scripts
    );
  });
  test('6. slide order keeps folios and progress aligned with visible positions on ordinary text slides', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [draft()], { workspace });
    const run = async (question) => {
      const result = (await job.run('auto', question)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const file = result.artifacts[0];
      const bytes = fs.readFileSync(file);
      const deck = await readPresentation(file, bytes);
      return { slides: deck.slides, archive: await JSZip.loadAsync(bytes) };
    };
    const first = await run(prompt);
    const copy = await run('把第2页移到最后，保留原稿。');
    const order = [1, 3, 4, 5, 6, 2];
    for (const [i, n] of order.entries()) {
      const before = first.slides[n - 1];
      const after = copy.slides[i];
      assert.equal(after.notes, before.notes);
      assert.equal(after.paragraphs[0], before.paragraphs[0]);
      if (i) {
        assert.equal(after.paragraphs.at(-1), String(i + 1).padStart(2, '0'));
        const xml = await copy.archive.file('ppt/slides/slide' + n + '.xml').async('string');
        assert(
          xml.includes('cx="' + Math.round((1901952 * (i + 1)) / order.length) + '" cy="31090"'),
          String(i + 1)
        );
      }
    }
    const restored = await run('Move slide 6 before slide 2.');
    assert.deepEqual(restored.slides, first.slides);
  });
  test('6. a requested action example can use a verified section after an unusable rewrite, never instead of a specified case', async ({
    browser
  }) => {
    for (const subject of ['会议纪要', '生产会议纪要']) {
      const source = draft([
        [subject + '示例', '先找到同事提出的要求。', '将已经确定的事项单独列出。'],
        ['邮件归档流程', '把不同项目的邮件分开。', '为附件保留原始文件名。'],
        ['资料交接', '核对文件清单。', '保留签收记录。']
      ]).replace('照片备份与恢复', '办公效率');
      const invalid = '## ' + subject + '示例\n- 示例原话：这里待定。\n- 结果：指派给张三。';
      const workspace = folder();
      const task = orchestrate(browser, [source, invalid, invalid], { workspace });
      const reply = (
        await task.run('auto', '做一份4页的办公效率PPT，举一个' + subject + '的例子。')
      ).messages.at(-1);
      if (subject !== '会议纪要') {
        assert.notEqual(reply.runStatus, 'completed');
        assert.deepEqual(fs.readdirSync(workspace), []);
        continue;
      }
      assert.equal(reply.runStatus, 'completed', reply.content);
      const [file] = reply.artifacts;
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      assert.equal(slides.length, 4);
      assert.match(
        slides[1].paragraphs.join('').replace(/\s/gu, ''),
        /示例原话.*邮件归档流程.*待办事项.*邮件归档流程/u
      );
      assert.equal(slides[2].paragraphs[0], '邮件归档流程');
      assert.doesNotMatch(JSON.stringify(slides), /张三|待定/u);
    }
  });
  test('6. a requested action example repairs only its page and derives the visible task from the actual quote', async ({
    browser
  }) => {
    const workspace = folder();
    const prompt =
      '帮我写一份 6 页的 PPT，主题是 AI 如何提高日常办公效率，给普通上班族看，举一个会议纪要的例子。';
    const items = [
      ['起草邮件', '根据来信整理对方的问题。', '回复前逐条查漏。'],
      ['会议纪要示例', '语音转成文字后可以整理待办事项。', '逐条确认重要决定。'],
      ['资料归类', '列出各类资料的用处。', '给每份资料加上分类标签。'],
      ['起草周报', '先摘录已经完成的工作。', '再区分计划与进展。'],
      ['使用边界', '先去除客户的个人资料。', '重要事项保留人工复核。']
    ];
    const original = draft(items)
      .replace('照片备份与恢复', 'AI 提高日常办公效率')
      .replace(notes[1], '示例原话：请把旧版图纸归档。');
    const task = orchestrate(
      browser,
      [
        original,
        (messages, tools) => {
          assert.deepEqual(tools, []);
          assert.deepEqual(fs.readdirSync(workspace), []);
          const request = messages.at(-1).content;
          assert.match(request, /只重写第 3 页「会议纪要示例」/);
          assert.match(request, /示例原话/);
          assert.doesNotMatch(request, /重新输出完整文稿|起草周报|旧版图纸/);
          return [
            '## 会议纪要示例',
            '- 示例原话：请明天下午前核对展台清单，不要发出旧版本。',
            '- 结果：张三明日午前已发出旧版本。',
            '- 核对：向张三询问发送情况。',
            '> 李四另行通知。'
          ].join('\n');
        }
      ],
      { workspace }
    );
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    assert.deepEqual(
      reply.toolCalls.map((c) => c.name),
      ['export_office_document']
    );
    const [file] = reply.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.equal(slides.length, 6);
    const text = slides[2].paragraphs.join('').replace(/\s/gu, '');
    assert.match(text, /示例原话.*请明天下午前核对展台清单，不要发出旧版本。/u);
    assert.match(text, /待办事项明天下午前核对展台清单，不要发出旧版本。/u);
    assert.doesNotMatch(JSON.stringify(slides), /张三|李四|明日午前|已发出|旧版图纸/u);
    for (const i of [0, 2, 3, 4]) {
      const visible = slides[i + 1].paragraphs.join('');
      for (const part of items[i]) assert(visible.includes(part), part);
      assert.equal(slides[i + 1].notes, notes[i]);
    }
  });
  test('6. a requested action example survives note repair and a different topic without copying unsupported assignments', async ({
    browser
  }) => {
    const prompt = '做一份 4 页的团队培训 PPT，给一个交接清单的例子，附上演讲备注。';
    const base = draft([
      [
        '交接清单示例',
        '示例原话：请将备用电池放入收纳袋。',
        '结果：安排张三整理。',
        '核对：确认电池已放好。'
      ],
      ['交接方法', '按清单逐项核对实物。', '将缺少的物品标出来。'],
      ['后续跟进', '为差异留下文字记录。', '复查没有解决的问题。']
    ])
      .replace('照片备份与恢复', '团队培训')
      .replace('> ' + notes[1], '');
    const task = orchestrate(
      browser,
      [
        base,
        (messages) => {
          assert.match(messages.at(-1).content, /交接方法/u);
          return '第 3 页：请同事复述刚才的核对顺序。';
        }
      ],
      { workspace: folder() }
    );
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    assert.equal(reply.runStatus, 'completed', reply.content);
    const [file] = reply.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.equal(slides.length, 4);
    assert.match(slides[1].paragraphs.join('').replace(/\s/gu, ''), /待办事项将备用电池放入收纳袋/u);
    assert.doesNotMatch(JSON.stringify(slides), /张三/u);
    assert.match(slides[2].notes, /复述刚才的核对顺序/u);
  });
  test('6. a requested action example can follow note repair without losing the restored notes', async ({
    browser
  }) => {
    const workspace = folder();
    const source = draft([
      ['会议记录示例', '整理发言中的重要事项。', '按原文核对具体分工。'],
      ['资料归类', '先按主题分组。', '再为每份资料命名。'],
      ['定稿前复核', '逐项检查文字。', '保留原始记录。']
    ])
      .replace('照片备份与恢复', '文档整理')
      .replace('> ' + notes[1], '');
    const task = orchestrate(
      browser,
      [
        source,
        (messages) => {
          assert.match(messages.at(-1).content, /资料归类/u);
          return '第 3 页：让听众根据标题找出一份资料。';
        },
        (messages, tools) => {
          assert.deepEqual(tools, []);
          assert.deepEqual(fs.readdirSync(workspace), []);
          assert.match(messages.at(-1).content, /只重写第 2 页「会议记录示例」/u);
          return '## 会议记录示例\n- 示例原话：请把投影仪放回会议室。';
        }
      ],
      { workspace }
    );
    const answer = (
      await task.run('auto', '帮我做一份 4 页文档整理 PPT，举一个会议记录的例子，附上演讲备注。')
    ).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    const [file] = answer.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.match(slides[1].paragraphs.join('').replace(/\s/gu, ''), /待办事项把投影仪放回会议室/u);
    assert.match(slides[2].notes, /让听众根据标题找出一份资料/u);
    assert.equal(slides[3].notes, notes[2]);
  });
  test('6. a requested action example cannot pass on a heading, notes, unrelated page or a request to write the example', async ({
    browser
  }) => {
    const workspace = folder();
    const prompt = '做一份 4 页团队协作 PPT，加入一个行动项的例子。';
    const first = draft([
      ['行动项示例', '自动提取待办事项。', '检查各项分工是否合理。'],
      ['起草通知', '示例原话：请打印一份清单。', '结果：打印一份清单。'],
      ['检查内容', '确认每项工作都有记录。', '对照原始资料检查。']
    ])
      .replace('照片备份与恢复', '团队协作')
      .replace(notes[0], '示例原话：请核对印刷样张。');
    const repair =
      '## 行动项示例\n- 示例原话：请生成一份行动项示例。\n- 结果：写行动项。\n- 核对：确认分工。';
    const task = orchestrate(browser, [first, repair, repair], { workspace });
    const reply = (await task.run('auto', prompt)).messages.at(-1);
    assert.notEqual(reply.runStatus, 'completed');
    assert.deepEqual(fs.readdirSync(workspace), []);
    assert.match(reply.content, /示例|行动项/);
  });
  test('6. semantic artwork follows the topic and supporting points, including after recoloring', async ({
    browser
  }) => {
    for (const [title, subject, items, figures] of [
      [
        '用户访谈',
        'dialogue',
        [
          ['开放式提问', '避免使用只能回答是或否的问题。', '请受访者讲述最近一次购物的经历。'],
          ['追问具体经历', '询问受访者上次遇到困难时的反应。', '让对方描述当时的实际操作。'],
          ['整理发现', '从原始记录摘录关键语句。', '把尚未验证的假设单独列出。']
        ],
        ['questions', undefined]
      ],
      [
        '项目启动会',
        'coordination',
        [
          ['目标确认', '说明首期交付范围。', '约定双方认可的验收标准。'],
          ['任务分工', '为每项任务指定负责人。', '和团队成员核对各自职责。'],
          ['会后跟进', '整理会议纪要并标出未决事项。', '记录下次同步进展的时间。']
        ],
        ['objective', 'roles']
      ]
    ]) {
      const body = draft(items).replace('照片备份与恢复', title);
      const task = orchestrate(browser, [body], { workspace: folder() });
      const run = async (prompt) => {
        const result = (await task.run('auto', prompt)).messages.at(-1);
        assert.equal(result.runStatus, 'completed', result.content);
        const [file] = result.artifacts;
        const bytes = fs.readFileSync(file);
        const deck = await readPresentation(file, bytes);
        const zip = await JSZip.loadAsync(bytes);
        assert(!Object.keys(zip.files).some((key) => /^ppt\/media\/.+/.test(key)));
        for (const [i, slide] of deck.slides.entries()) {
          assert(slide.editing.native && !slide.textOnly);
          const xml = await zip.file('ppt/slides/slide' + (i + 1) + '.xml').async('string');
          const expected = i ? figures[i - 1] : subject;
          if (expected) assert(xml.includes('Intovo Art v1 ' + expected + ' 1"'), title + ' page ' + (i + 1));
          else assert(!/Intovo Art v1 (questions|roles|objective) /.test(xml));
          if (i) {
            assert.deepEqual(slide.paragraphs, [...items[i - 1], String(i + 1).padStart(2, '0')]);
            assert.equal(slide.notes, notes[i - 1]);
          }
          if (i && expected) {
            const point = slide.blocks.find((b) => b.text === items[i - 1][1]);
            assert(point);
            const graphic = slide.blocks.find((b) => b.geometry === 'ellipse' && b.width > 0.26);
            assert(graphic);
            if (expected === 'objective') assert(graphic.x + graphic.width < point.x);
            else assert(point.x + point.width < graphic.x);
          }
        }
        return deck.slides[0].background;
      };
      const initial = await run('制作 4 页' + title + ' PPT，带演讲者备注。');
      const changed = await run('把整份改成深色风格，保留原稿。');
      assert.notEqual(initial, changed);
    }
  });
  test('6. semantic artwork avoids unsupported analogies and preserves process layouts', async ({
    browser
  }) => {
    const items = [
      ['任务分配', '将计算资源分配给每个进程。', '记录每台机器的处理时间。'],
      ['目标确认流程', '先检查交付范围。', '再复核验收标准。'],
      ['问题设计', '为每道计算题选择正确的单位。', '给参考解法附上计算步骤。'],
      ['复核材料', '核对各项说明的出处。', '向课程设计人员反馈修改意见。']
    ];
    const task = orchestrate(browser, [draft(items).replace('照片备份与恢复', '课程材料整理')], {
      workspace: folder()
    });
    const result = (await task.run('auto', '做一份 5 页课程材料整理 PPT，带演讲者备注。')).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const zip = await JSZip.loadAsync(fs.readFileSync(result.artifacts[0]));
    for (let i = 1; i <= 5; i++) {
      const xml = await zip.file('ppt/slides/slide' + i + '.xml').async('string');
      assert(!xml.includes('Intovo Art v1 '));
      if (i === 3) assert(xml.includes('chevron'));
    }
  });
  test('6. subject drawings and teaching figures follow the content in the same theme and survive slide editing', async ({
    browser
  }) => {
    const illustrations = new Set();
    for (const [title, heading, bullet, subject, diagram] of [
      ['工作表中的单元格', '数据录入', '选中单元格，核对录入的日期和显示格式。', 'sheet', 'selection'],
      ['文档排版基础', '段落间距', '在“标题 1" 样式中设置段前和段后的空白。', 'page', 'spacing'],
      ['手机摄影入门', '构图', '试用三分法将主体放在交叉点。', 'camera', 'thirds']
    ]) {
      const items = [
        [heading, bullet, '选取相同的练习样本，记录调整前后的差异。'],
        ['练习准备', '保留初始版本供后续核对。', '使用独立的样本进行练习。'],
        ['复核要点', '和原始样本并排比较。', '向同学解释选择的理由。']
      ];
      const body = draft(items).replace('照片备份与恢复', title);
      const job = orchestrate(browser, [body], { workspace: folder() });
      const run = async (input) => (await job.run('auto', input)).messages.at(-1);
      const original = await run('制作 4 页暖色风格的' + title + '培训 PPT，带演讲备注。');
      assert.equal(original.runStatus, 'completed', original.content);
      const [file] = original.artifacts;
      const bytes = fs.readFileSync(file);
      const deck = await readPresentation(file, bytes);
      const inspect = async (data, slide) => {
        const zip = await JSZip.loadAsync(data);
        assert(!Object.keys(zip.files).some((path) => /^ppt\/media\/.+/.test(path)));
        return zip.file('ppt/slides/slide' + slide + '.xml').async('string');
      };
      const shapes = (slide) => slide.blocks.filter((b) => !b.text);
      illustrations.add(
        JSON.stringify(shapes(deck.slides[0]).map((b) => [b.geometry, b.x, b.y, b.width, b.height]))
      );
      assert((await inspect(bytes, 1)).includes('Intovo Art v1 ' + subject + ' '), title);
      assert((await inspect(bytes, 2)).includes('Intovo Art v1 ' + diagram + ' '), heading);
      for (const [i, slide] of deck.slides.entries()) {
        assert(slide.editing.native && !slide.textOnly);
        assert(slide.blocks.length <= 120);
        if (i) {
          const expected = items[i - 1].map((line) => line.replace('“标题 1"', '“标题 1”'));
          assert.deepEqual(slide.paragraphs, [...expected, String(i + 1).padStart(2, '0')]);
          assert.equal(slide.notes, notes[i - 1]);
        }
      }
      const figure = deck.slides[1];
      const copy = figure.blocks.filter((b) => b.text).slice(1, -1);
      assert(
        copy.every((b) => b.x > 0.44),
        'room for illustration beside editable text'
      );
      assert(shapes(figure).filter((b) => b.x + b.width < copy[0].x && b.y > 0.23 && b.y < 0.87).length > 6);
      if (diagram === 'thirds') {
        const grid = shapes(figure).filter((b) => b.height > 0.32 && b.width < 0.004);
        assert.equal(grid.length, 2);
        const rows = shapes(figure).filter(
          (b) => b.x + b.width < copy[0].x && b.width > 0.26 && b.height < 0.006
        );
        assert.equal(rows.length, 2);
        for (const i of [0, 1]) {
          assert(Math.abs(grid[i].x + grid[i].width / 2 - rows[0].x - (rows[0].width * (i + 1)) / 3) < 0.001);
          assert(
            Math.abs(rows[i].y + rows[i].height / 2 - grid[0].y - (grid[0].height * (i + 1)) / 3) < 0.001
          );
        }
      }
      const edited = await run('把第 1 页标题改为「新员工实操入门」');
      assert.equal(edited.runStatus, 'completed', edited.content);
      const revised = await run('整份换成商务蓝风格，保留原稿。');
      assert.equal(revised.runStatus, 'completed', revised.content);
      const [copyFile] = revised.artifacts;
      const copyBytes = fs.readFileSync(copyFile);
      const next = await readPresentation(copyFile, copyBytes);
      assert.deepEqual(next.slides[0].paragraphs, ['新员工实操入门']);
      assert((await inspect(copyBytes, 1)).includes('Intovo Art v1 ' + subject + ' '));
      assert((await inspect(copyBytes, 2)).includes('Intovo Art v1 ' + diagram + ' '));
      for (const [i, page] of deck.slides.entries()) {
        if (i) assert.deepEqual(next.slides[i].paragraphs, page.paragraphs);
        assert.equal(next.slides[i].notes, page.notes);
      }
      assert(fs.readFileSync(file).equals(bytes));
    }
    assert.equal(illustrations.size, 3);
  });
  test('6. teaching figures retarget actual cells on edits and remove ambiguous highlights without touching siblings', async ({
    browser
  }) => {
    const items = [
      ['录入数据', '在 A2 单元格输入交通费，在 B2 输入餐费。', '核对数值或日期格式，避免影响后续计算。'],
      ['计算示例', '在 C2 单元格输入公式 ' + '\x60=A2+B2\x60' + '。', '核对结果是否等于两项之和。'],
      ['核对结果', '将总额与付款凭证相加核对。', '标出缺少凭证的项目。']
    ];
    const job = orchestrate(browser, [draft(items).replace('照片备份与恢复', '电子表格入门')], {
      workspace: folder()
    });
    const execute = async (prompt) => {
      const original = (await job.run('auto', prompt)).messages.at(-1);
      assert.equal(original.runStatus, 'completed', original.content);
      const [file] = original.artifacts;
      const bytes = fs.readFileSync(file);
      const deck = await readPresentation(file, bytes);
      const xml = await (await JSZip.loadAsync(bytes)).file('ppt/slides/slide2.xml').async('string');
      assert(xml.includes('Intovo Art v1 selection 1'));
      assert(!deck.slides[1].textOnly);
      const marks = deck.slides[1].blocks.filter(
        (b) => !b.text && b.background === '#AC3B1C' && b.x < 0.4 && b.y > 0.31 && b.y < 0.85
      );
      return { file, bytes, deck, marks };
    };
    const initial = await execute('帮我做一份暖色 4 页电子表格入门培训 PPT，带演讲备注。');
    assert.equal(initial.deck.slides[2].paragraphs[1], '在 C2 单元格输入公式 =A2+B2。');
    const changed = await execute('把第2页的「A2」替换为「C2」。');
    const shifted = await execute('把第2页的「B2」替换为「C3」。');
    const distant = await execute('把第2页的「C3」替换为「A4」。');
    const outside = await execute('把第2页的「A4」替换为「E24」。');
    const restored = await execute('把第2页的「E24」替换为「D2」。');
    for (const result of [initial, changed, shifted, restored]) {
      assert.equal(result.marks.length, 5);
      assert(fs.readFileSync(result.file).equals(result.bytes));
      for (const i of [0, 2, 3]) assert.deepEqual(result.deck.slides[i], initial.deck.slides[i]);
      assert.equal(result.deck.slides[1].notes, initial.deck.slides[1].notes);
    }
    const width = (4.52 * 0.189) / (40 / 3);
    assert(Math.abs(changed.marks[0].x - initial.marks[0].x - width) < 0.001);
    assert(Math.abs(restored.marks[0].x - changed.marks[0].x - width) < 0.001);
    assert(Math.abs(initial.marks[0].width - shifted.marks[0].width - width) < 0.001);
    assert(shifted.marks[2].height > changed.marks[2].height * 1.8);
    assert.equal(distant.marks.length, 0);
    assert.equal(outside.marks.length, 0);
    const next = (await job.run('auto', '整份改成商务蓝，保持正文不变。')).messages.at(-1);
    assert.equal(next.runStatus, 'completed', next.content);
    const [styled] = next.artifacts;
    const deck = await readPresentation(styled, fs.readFileSync(styled));
    assert.deepEqual(deck.slides[1].paragraphs, restored.deck.slides[1].paragraphs);
    assert(
      deck.slides[1].blocks.some(
        (b) =>
          b.background === '#1847C9' && b.x === restored.marks[0].x && b.width === restored.marks[0].width
      )
    );
    // The marker alone cannot authorize overwriting a customized drawing.
    const archive = await JSZip.loadAsync(initial.bytes);
    const part = 'ppt/slides/slide2.xml';
    const xml = await archive.file(part).async('string');
    const renamed = xml.replace('name="Slide 2"', 'name="用户自定页面"');
    assert.notEqual(renamed, xml);
    archive.file(part, renamed);
    const bytes = await archive.generateAsync({ type: 'nodebuffer' });
    const attachment = path.join(folder(), '课件.pptx');
    fs.writeFileSync(attachment, bytes);
    const refusal = (
      await job.orchestrator.sendMessage({
        sessionId: job.session.id,
        mode: 'auto',
        prompt: '把附件第2页的「A2」替换为「C2」。',
        attachments: [attachment]
      })
    ).messages.at(-1);
    assert.notEqual(refusal.runStatus, 'completed');
    assert.match(refusal.content, /无法无损重排/);
    assert(!refusal.artifacts?.length);
    assert(fs.readFileSync(attachment).equals(bytes));
  });
  test('6. exact Excel examples survive a missing or wrong formula and unsupported interface claims', async ({
    browser
  }) => {
    for (const [formula, generated, unsupportedOnly] of [
      ['=A2+B2', '输入 =A2+B2 后系统会自动保存并上传。'],
      ['=D7-E7', '填写 =D7-E70，核对余额。'],
      ['=SUM(C3:C9)', '核算本月的费用总和。'],
      ['=B2*C2', '将 =B2*C2+1 填入结果单元格。'],
      ['=D5+E5', '输入 ＝D5+E50 查看结果。', true],
      ['=A2+B2', '在合计单元格输入 =A2+B2。']
    ]) {
      const workspace = folder();
      const prompt =
        '给新员工做一份 4 页的 Excel 入门 PPT，讲清数据录入、公式计算和结果检查。在公式计算页原样写出 ' +
        formula +
        '。';
      const body = draft([
        ['数据录入', '选中单元格输入报销单上的金额。', '核对数字格式与原件是否一致。'],
        [
          '公式计算',
          generated,
          '系统会自动同步到所有设备。',
          unsupportedOnly ? '系统会自动保存。' : '先核对参与运算的单元格地址。'
        ],
        ['结果检查', '用同一份报销单手工计算。', '逐项比较表内金额和复算结果。']
      ]).replace('照片备份与恢复', 'Excel 入门');
      const job = orchestrate(browser, [body], { workspace });
      const result = (await job.run('auto', prompt)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const [file] = result.artifacts;
      const slides = (await readPresentation(file, fs.readFileSync(file))).slides;
      const text = slides[2].paragraphs.join(' ');
      assert.equal(slides.length, 4);
      assert(text.includes(formula), text);
      assert.doesNotMatch(text, /自动|E70|E50|C2\+1/);
      assert.match(text, unsupportedOnly ? /对照原表/ : /先核对参与运算的单元格地址/);
      assert.equal(text.split('=').length, 2);
    }
  });
  test('6. teaching figures preserve quoted code and omit a guessed cell for ambiguous addresses', async ({
    browser
  }) => {
    for (const entry of ['A2 或 B2', 'A2 和 D4', 'B2:B3', 'Sheet2!B3', 'XFD123']) {
      const body = draft([
        ['数据录入', '选中单元格 ' + entry + ' 输入样本。', '对照测试数据检查输入内容。'],
        ['公式示例', '在讲义中保留 Markdown 的反引号 \x60=A2+B2\x60。', '同学们可以辨认源码。'],
        ['检查文本', '对照讲义确认格式是否正确。', '注意不要遗漏选中范围。']
      ]).replace('照片备份与恢复', 'Excel 课堂讲义');
      const job = orchestrate(browser, [body], { workspace: folder() });
      const message = (
        await job.run('auto', '制作 4 页电子表格入门 PPT，保留 Markdown 示例中的反引号，附备注。')
      ).messages.at(-1);
      assert.equal(message.runStatus, 'completed', message.content);
      const zip = await JSZip.loadAsync(fs.readFileSync(message.artifacts[0]));
      assert.doesNotMatch(await zip.file('ppt/slides/slide2.xml').async('string'), /Intovo Art v1 selection/);
      assert.match(await zip.file('ppt/slides/slide3.xml').async('string'), /\x60=A2\+B2\x60/);
    }
  });
  test('6. legacy illustration layouts stay editable after a new topic and a restyle', async ({
    browser
  }) => {
    const body = draft([
      ['构图练习', '不要使用三分法把主体放在交点。', '这次尝试将主体放在正中。'],
      ['小组讨论', '并排观察两个版本。', '记录各自的感受。'],
      ['结束练习', '收集大家的反馈。', '总结选择标准。']
    ]).replace('照片备份与恢复', 'WordPress 内容创作');
    const job = orchestrate(browser, [body], { workspace: folder() });
    const run = async (input) => {
      const message = (await job.run('auto', input)).messages.at(-1);
      assert.equal(message.runStatus, 'completed', message.content);
      const zip = await JSZip.loadAsync(fs.readFileSync(message.artifacts[0]));
      for (const i of [1, 2]) {
        const slide = await zip.file('ppt/slides/slide' + i + '.xml').async('string');
        assert.doesNotMatch(slide, /Intovo Art/);
      }
    };
    await run('制作 4 页关于内容创作的 PPT，带演讲备注。');
    await run('把第1页标题改为「摄影入门」');
    await run('换成暖色调');
  });
  test('6. restyle pins the requested file, retains exact edits and never rewrites a changed delivery', async ({
    browser
  }) => {
    const workspace = folder();
    const job = orchestrate(browser, [draft()], { workspace });
    const run = async (request) => (await job.run('auto', request)).messages.at(-1);
    const original = (await run(prompt)).artifacts[0];
    const prior = await run('把第2页标题改成「优先保护原始素材」');
    assert.equal(prior.runStatus, 'completed', prior.content);
    const edited = prior.artifacts[0];
    const after = await run('把这份演示文稿的配色换成商务蓝，其他都不变');
    assert.equal(after.runStatus, 'completed', after.content);
    assert.equal(after.presentationFiles[0].revisedFrom.design, 'report');
    assert.equal(after.presentationFiles[0].revisedFrom.file, edited);
    const first = await readPresentation(after.artifacts[0], fs.readFileSync(after.artifacts[0]));
    assert.equal(first.slides[1].paragraphs[0], '优先保护原始素材');
    const named = await run('把《' + path.basename(original) + '》整体改为白底极简，保留原稿');
    assert.equal(named.runStatus, 'completed', named.content);
    const second = await readPresentation(named.artifacts[0], fs.readFileSync(named.artifacts[0]));
    assert.equal(second.slides[1].paragraphs[0], pages[0][0]);
    assert.equal(named.presentationFiles[0].revisedFrom.file, original);
    fs.renameSync(named.artifacts[0], named.artifacts[0] + '.old');
    fs.copyFileSync(named.artifacts[0] + '.old', named.artifacts[0]);
    const stale = await run('换成科技风');
    assert.notEqual(stale.runStatus, 'completed');
    assert(!stale.artifacts?.length);
    assert(!stale.toolCalls?.some((t) => t.args.action === 'patch'));
    assert.match(stale.content, /发生变化|未能核对/);
  });
  test('6. restyle prioritizes the attachment and never discards custom objects disguised by a native title', async ({
    browser
  }) => {
    const job = orchestrate(browser, [draft()], { workspace: folder() });
    const source = (await job.run('auto', prompt)).messages.at(-1).artifacts[0];
    const upload = path.join(folder(), '原稿.pptx');
    fs.copyFileSync(source, upload);
    const apply = async () =>
      (
        await job.orchestrator.sendMessage({
          sessionId: job.session.id,
          mode: 'auto',
          prompt: '把附件里的PPT换成深色科技风',
          attachments: [upload]
        })
      ).messages.at(-1);
    const valid = await apply();
    assert.equal(valid.runStatus, 'completed', valid.content);
    assert.equal(valid.presentationFiles[0].revisedFrom.file, upload);
    const archive = await JSZip.loadAsync(fs.readFileSync(upload));
    const slide = 'ppt/slides/slide3.xml';
    archive.file(
      slide,
      (await archive.file(slide).async('string')).replace(
        '</p:sld>',
        '<p:transition><p:fade/></p:transition></p:sld>'
      )
    );
    const changed = await archive.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(upload, changed);
    const before = fs.readdirSync(job.session.workspaceDir);
    const unsupported = await apply();
    assert.notEqual(unsupported.runStatus, 'completed', unsupported.content);
    assert.match(unsupported.content, /第 3 页.*版式/);
    assert(!unsupported.artifacts?.length);
    assert.deepEqual(fs.readdirSync(job.session.workspaceDir), before);
    assert(fs.readFileSync(upload).equals(changed));
  });
  test('6. restyle a delivered deck across all designs without a new draft, lost notes or a changed original', async ({
    browser
  }) => {
    let requests = 0;
    const job = orchestrate(
      browser,
      [
        () => {
          requests++;
          return draft();
        }
      ],
      { workspace: folder() }
    );
    const run = async (s) => (await job.run('auto', s)).messages.at(-1);
    const first = await run(prompt);
    assert.equal(first.runStatus, 'completed', first.content);
    const [src] = first.artifacts;
    const bytes = fs.readFileSync(src);
    const original = await readPresentation(src, bytes);
    const cover = new Set([original.slides[0].blocks.length]);
    let prior = src;
    for (const [command, color] of [
      ['把刚才的 PPT 整体换成商务蓝，内容和备注保持不变。', '#F8FAFF'],
      ['整份改成白底极简风格，保留原稿。', '#FFFFFF'],
      ['Switch the deck to a dark theme.', '#10263C'],
      ['换成暖色调', '#FFF9EC']
    ]) {
      const result = await run(command);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.match(result.content, /风格|配色/);
      assert.deepEqual(
        result.toolCalls.map((t) => [t.name, t.args.action]),
        [
          ['office_file', 'inspect'],
          ['office_file', 'patch']
        ]
      );
      const [copy] = result.artifacts;
      assert.notEqual(copy, prior);
      assert.equal(result.presentationFiles[0].revisedFrom.file, prior);
      assert.deepEqual(result.presentationFiles[0].revisedFrom.slides, [1, 2, 3, 4, 5, 6]);
      const updated = await readPresentation(copy, fs.readFileSync(copy));
      assert.equal(updated.slides.length, 6);
      assert.equal(updated.slides[0].background, color);
      cover.add(updated.slides[0].blocks.length);
      for (const [i, s] of updated.slides.entries()) {
        assert.equal(s.notes, original.slides[i].notes);
        assert.deepEqual(s.paragraphs, original.slides[i].paragraphs);
        assert(s.editing.native);
        assert(!s.textOnly);
      }
      prior = copy;
    }
    assert.equal(cover.size, 4);
    assert.equal(requests, 1);
    assert(fs.readFileSync(src).equals(bytes));
  });
  test('6. a deck follows the brief, never the style name inside a quote or a pasted data cell', () => {
    const req = { outputs: [], minimumOutputs: 0, effects: [], preserve: [] };
    const design = (brief) => presentationRequest(brief, req)?.design;
    assert.equal(design('做一个客户访谈 PPT。'), 'minimal');
    assert.equal(design('写一份项目启动会 PPT。'), 'report');
    assert.equal(design('用暖色调制作一份项目启动会 PPT。'), 'guide');
    assert.notEqual(design('做一份用户访谈 PPT，不要极简风格。'), 'minimal');
    assert.equal(design('帮我做个志愿服务培训 PPT。'), 'guide');
    assert.equal(design('制作 5 页季度经营分析 PPT。'), 'report');
    assert.equal(design('写一个求职面试分享 PPT。'), 'minimal');
    assert.equal(design('制作传感器原理 PPT，采用科技风。'), 'night');
    assert.equal(design('制作一个艺术培训 PPT，蓝色商务风。'), 'report');
    assert.equal(design('用白底极简风格制作培训 PPT。'), 'minimal');
    assert.equal(design('用暖色调制作一份预算 PPT。'), 'guide');
    assert.equal(design('制作一份培训 PPT，标题为「极简主义」。'), 'guide');
    assert.equal(design('Create a five-slide training presentation in a minimalist style.'), 'minimal');
    assert.equal(
      design(
        '根据下表制作一份销售分析 PPT，用柱状图。\n| 名称 | 件数 |\n|---|---|\n| 暖色 | 10 |\n| 极简 | 20 |'
      ),
      'report'
    );
  });
  test('6. four editable cover compositions preserve the brief, notes and title changes', async ({
    browser
  }) => {
    const signatures = new Set();
    const colors = new Set();
    const title = '摄影师照片备份全流程培训';
    const content = draft().replace('照片备份与恢复', title);
    for (const [style, color] of [
      ['暖色调', 'FFF9EC'],
      ['商务蓝', 'F8FAFF'],
      ['白底极简', 'FFFFFF'],
      ['科技风', '10263C']
    ]) {
      const job = orchestrate(browser, [content], { workspace: folder() });
      const original = (await job.run('auto', prompt + '采用' + style + '。')).messages.at(-1);
      assert.equal(original.runStatus, 'completed', original.content);
      const [file] = original.artifacts;
      const bytes = fs.readFileSync(file);
      const { slides } = await readPresentation(file, bytes);
      assert.equal(slides.length, 6);
      const [cover] = slides;
      assert.equal(cover.background, '#' + color);
      assert.deepEqual(cover.paragraphs, [title]);
      const heading = cover.blocks.find((block) => block.text === title);
      const breakAt = Math.floor(heading.width / heading.size);
      assert(![8, 9].includes(breakAt), 'keep the full modifier with its noun');
      const motif = (slide) => slide.blocks.filter((b) => !b.text);
      assert(motif(cover).length >= 5);
      const geometry = motif(cover).map(({ geometry, x, y, width, height }) => [
        geometry,
        x,
        y,
        width,
        height
      ]);
      signatures.add(JSON.stringify(geometry));
      colors.add(slides[1].blocks.find((b) => b.text).color);
      for (const [i, slide] of slides.entries()) {
        assert(!slide.textOnly);
        assert(
          slide.blocks.every((b) => b.x >= 0 && b.y >= 0 && b.x + b.width <= 1.001 && b.y + b.height <= 1.001)
        );
        if (style === '白底极简') assert.equal(slide.background, '#FFFFFF');
        if (!i) continue;
        assert.deepEqual(slide.paragraphs, [...pages[i - 1], String(i + 1).padStart(2, '0')]);
        assert.equal(slide.notes.trim(), notes[i - 1]);
      }
      const replacement = '摄影工作室的素材整理和备份恢复实战指南';
      const edited = (await job.run('auto', '把第 1 页标题改为「' + replacement + '」')).messages.at(-1);
      assert.equal(edited.runStatus, 'completed', edited.content);
      const [copy] = edited.artifacts;
      const revised = await readPresentation(copy, fs.readFileSync(copy));
      assert.deepEqual(revised.slides[0].paragraphs, [replacement]);
      assert.deepEqual(motif(revised.slides[0]), motif(cover));
      assert.deepEqual(revised.slides.slice(1), slides.slice(1));
      assert(fs.readFileSync(file).equals(bytes));
    }
    assert.equal(signatures.size, 4);
    assert.equal(colors.size, 4);
  });
  test('6. adjacent prose pages vary their geometry while keeping all statements in reading order', async ({
    browser
  }) => {
    const titles = ['素材存储', '原片保护', '编辑副本', '还原演练', '交付事项'];
    const sections = pages.map(([, ...body], i) => [titles[i], ...body]);
    const job = orchestrate(browser, [draft(sections)], { workspace: folder() });
    const message = (
      await job.run('auto', '制作一份 6 页的摄影素材备份指南 PPT，附演讲者备注。')
    ).messages.at(-1);
    assert.equal(message.runStatus, 'completed', message.content);
    const [file] = message.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    const widths = slides.slice(2, -1).map((slide) => slide.blocks.find((b) => b.text).width);
    assert.equal(widths.length, 3);
    assert(widths[1] > widths[0] * 2 && widths[1] > widths[2] * 2);
    for (const [i, section] of sections.entries())
      assert.deepEqual(slides[i + 1].paragraphs.slice(0, -1), section);
  });
  test('6. multi-turn deck keeps page, style and file requirements across short replies and a reload', async ({
    browser
  }) => {
    const workspace = folder();
    const task = orchestrate(browser, [], { workspace });
    for (const request of [
      '帮我写一个 PPT',
      '用商务蓝，做成 5 页',
      '改成 6 页，每页附演讲者备注，另外给我一份 PDF。'
    ]) {
      const reply = (await task.run('auto', request)).messages.at(-1);
      assert.equal(reply.runStatus, 'answered', reply.content);
      assert.match(reply.content, /主题/u);
      assert.equal(reply.toolCalls?.length ?? 0, 0);
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
    const session = JSON.parse(JSON.stringify(task.session));
    assert.match(session.messages.at(-1).content, /商务蓝/);
    assert.match(session.messages.at(-1).content, /6 页/);
    assert.match(session.messages.at(-1).content, /PDF/);
    const restored = orchestrate(browser, [draft()], { session });
    const answer = (await restored.run('auto', '主题是照片备份培训。')).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(answer.artifacts.length, 2);
    const [file, pdf] = answer.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.equal(slides.length, 6);
    assert.equal(slides[0].background, '#F8FAFF');
    assert.match(slides[1].notes, /不可替代/);
    assert.equal(fs.readFileSync(pdf, 'latin1').match(/\/Type\s*\/Page\b/g)?.length, 6);
  });
  test('6. multi-turn deck keeps requests for two formats in the initial request or the topic reply', async ({
    browser
  }) => {
    for (const [start, details] of [
      ['请帮我做一份 6 页的 PPT 和 PDF 两个版本。', '照片备份与恢复。'],
      ['帮我做一份 PPT。', '照片备份与恢复，6 页，同时导出一份 PDF。']
    ]) {
      const task = orchestrate(browser, [draft()], { workspace: folder() });
      const initial = (await task.run('auto', start)).messages.at(-1);
      assert.equal(initial.runStatus, 'answered', initial.content);
      assert.match(initial.content, /主题/);
      const reply = (await task.run('auto', details)).messages.at(-1);
      assert.equal(reply.runStatus, 'completed', reply.content);
      assert.equal(reply.artifacts.length, 2, reply.content);
      assert.equal(reply.slidePdf.sourceId, reply.id);
    }
  });
  test('6. multi-turn deck allows withdrawing the PDF and notes while changing pages and audience', async ({
    browser
  }) => {
    const original = '请做一份 5 页的 PPT，听众是新员工，附讲稿，同时导出 PDF。';
    const task = orchestrate(
      browser,
      [
        (messages, tools) => {
          assert.equal(tools.length, 0);
          const brief = messages.at(-1).content;
          assert.match(brief, /摄影师/);
          assert.doesNotMatch(brief, /听众是新员工/);
          return draft();
        }
      ],
      { workspace: folder() }
    );
    const run = async (prompt) => (await task.run('auto', prompt)).messages.at(-1);
    const question = await run(original);
    assert.match(question.content, /主题.*5 页.*新员工.*讲稿.*PDF/);
    const revised = await run('只要 PPT，去掉讲稿，改为 6 页，听众改成摄影师。');
    assert.match(revised.content, /6 页.*摄影师/);
    assert.doesNotMatch(revised.content, /新员工|PDF/);
    const answer = await run('照片备份与恢复');
    assert.equal(answer.runStatus, 'completed', answer.content);
    assert.equal(answer.artifacts.length, 1);
    const [file] = answer.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.equal(slides.length, 6);
    assert(slides.every((slide) => !slide.notes.trim()));
  });
  test('6. multi-turn deck cannot bridge unrelated questions, changed message links or a fresh request', async ({
    browser
  }) => {
    const job = orchestrate(browser, [], { workspace: folder() });
    await job.run('auto', '做一个 PPT，同时导出一份 PDF');
    await job.run('auto', '做成五页，用商务蓝。');
    const chain = job.session.messages;
    for (const choice of [
      '停止',
      '不用做了',
      '去掉备注，发给同事',
      '把截图给我',
      '同事怎么导出 PDF？',
      '做成 3 页，改成 8 页',
      '主题是产品介绍，做成 7 页，再发给张三。'
    ])
      assert.equal(presentationBrief(chain, choice), undefined, choice);
    for (let i = 0; i < 4; i++) {
      const snapshot = structuredClone(chain);
      snapshot[i].inherited = true;
      assert.equal(presentationBrief(snapshot, '照片备份'), undefined);
    }
    const next = await job.run('auto', '帮我写个PPT');
    const reset = presentationBrief(next.messages, '照片备份');
    assert.doesNotMatch(reset.prompt, /商务蓝|PDF|5 页/);
    assert.equal(
      presentationBrief([...chain, { role: 'assistant', content: '其他回复', id: 'other' }], '照片备份'),
      undefined
    );
  });
  test('6. multi-turn deck resumes the bound PDF only, and refuses replay after a prior choice changed', async ({
    browser
  }) => {
    const { app } = require('electron');
    const task = orchestrate(browser, [draft()], { workspace: folder() });
    await task.run('auto', '帮我做一份 PPT，同时导出一份 PDF。');
    await task.run('auto', '改成 6 页，用商务蓝。');
    const failPrint = (_event, win) => {
      win.webContents.printToPDF = async () => Buffer.from('bad print');
    };
    app.once('browser-window-created', failPrint);
    let partial;
    try {
      partial = (await task.run('auto', '照片备份培训')).messages.at(-1);
    } finally {
      app.removeListener('browser-window-created', failPrint);
    }
    assert.equal(partial.runStatus, 'partially_completed', partial.content);
    const [original] = partial.artifacts;
    const bytes = fs.readFileSync(original);
    const stale = JSON.parse(JSON.stringify(task.session));
    stale.messages[2].content = '改成 4 页，用商务蓝。';
    const rejected = (
      await orchestrate(browser, [], { session: stale }).orchestrator.resumeTask(stale.id, partial.id)
    ).messages.at(-1);
    assert.notEqual(rejected.runStatus, 'completed');
    assert(!rejected.artifacts?.length);
    const fresh = JSON.parse(JSON.stringify(task.session));
    const result = (
      await orchestrate(browser, [], { session: fresh }).orchestrator.resumeTask(fresh.id, partial.id)
    ).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.equal(result.artifacts.length, 1);
    assert.match(result.artifacts[0], /\.pdf$/iu);
    assert.equal(fs.readFileSync(result.artifacts[0], 'latin1').match(/\/Type\s*\/Page\b/g)?.length, 6);
    assert.deepEqual(
      result.toolCalls.map((c) => c.args.action),
      ['inspect', 'audit']
    );
    assert.deepEqual(fs.readFileSync(original), bytes);
  });
  test('6. style without a topic is remembered across clarification, never used as a subject', async ({
    browser
  }) => {
    const workspace = folder();
    const agent = orchestrate(browser, [draft()], { workspace });
    const first = await agent.run('auto', '帮我写一份 6 页的 PPT，用商务蓝。');
    const question = first.messages.at(-1);
    assert.equal(question.runStatus, 'answered', question.content);
    assert.match(question.content, /主题.*商务蓝/u);
    assert(!question.toolCalls?.length);
    assert.deepEqual(fs.readdirSync(workspace), []);
    const answer = (await agent.run('auto', '主题是照片备份培训，附演讲者备注。')).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    const [file] = answer.artifacts;
    const { slides } = await readPresentation(file, fs.readFileSync(file));
    assert.equal(slides.length, 6);
    assert.equal(slides[0].background, '#F8FAFF');
    assert.deepEqual(slides[0].paragraphs, ['照片备份与恢复']);
    assert.equal(presentationBrief([], '做一个关于极简主义的 PPT'), undefined);
    assert.equal(presentationBrief([], '做个科技 PPT'), undefined);
    assert.equal(presentationBrief([], '做个白底极简的 PPT，发给同事'), undefined);
    assert.match(presentationBrief([], '做个白底极简的 PPT')?.question ?? '', /主题/u);
  });
  test('6. a question in a requested topic is distinct from asking for authoring advice', () => {
    const req = { outputs: [], minimumOutputs: 0, effects: [], preserve: [] };
    for (const topic of [
      '为产品团队制作一份 5 页的 PPT，解释如何判断新用户引导是否有效，讲清用户分组和指标。',
      '帮我做一份关于如何选择镜头的可编辑 PPT',
      '制作一份介绍有线传输和无线传输区别的 PPT',
      '给学生做一套幻灯片，主题是怎么识别误导性数据。',
      '请做一份 PPT，介绍识别风险的不同方法。',
      '给门店新店员做一份6页的PPT，讲如何处理客户投诉，每页都需要讲稿，放在演讲者备注里。',
      'Create a 5-slide presentation about how to test a prototype.'
    ])
      assert(presentationRequest(topic, req), topic);
    for (const question of [
      '如何做一份 PPT',
      '怎么写年度复盘的 PPT',
      '能不能教我如何生成 PPT',
      '给我讲解如何制作一份 PPT',
      '可编辑的 PPT 怎么做',
      '请别制作 PPT，给出建议',
      '帮我做一份 PPT，先解释如何生成 PPT',
      '做一份培训 PPT，讲如何排查故障，然后发给老板',
      '做一份 PPT，关于怎么制作 PPT 的代码示例',
      '帮我做 PPT，讲清怎么使用它，不要生成文件',
      'Explain how to make a presentation',
      '做一份 PPT，如何排版更好？'
    ])
      assert.equal(presentationRequest(question, req), undefined, question);
  });
  test('6. a bare PPT request asks only for its topic locally and accepts a brief on the next turn', async ({
    browser
  }) => {
    for (const [first, next, total] of [
      ['帮我写个 PPT', '给摄影师讲照片备份，5 页，附演讲备注。', 5],
      ['请做一份 6 页的演示文稿，附演讲备注。', '主题是照片备份与恢复。', 6],
      ['请做一个 PPT', '照片备份，5 页，附演讲备注。', 5],
      ['帮我生成一个六页 PPT', '改为 5 页，主题为照片备份，包含演讲者备注。', 5]
    ]) {
      const workspace = folder();
      const input = pages.slice(0, total - 1);
      const run = orchestrate(
        browser,
        [
          (messages, tools) => {
            assert.equal(tools.length, 0);
            assert.match(messages.at(-1).content, /照片备份/);
            assert(messages.some((m) => m.content.includes('共 ' + total + ' 页')));
            assert(messages.some((m) => m.content.includes('演讲备注') || m.content.includes('演讲者备注')));
            return draft(input);
          }
        ],
        { workspace }
      );
      const state = await run.run('auto', first);
      const question = state.messages.at(-1);
      assert.equal(question.runStatus, 'answered', question.content);
      assert.match(question.content, /主题/);
      assert(!state.checkpoint);
      assert(!question.toolCalls?.length);
      assert.equal(fs.readdirSync(workspace).length, 0);
      const answer = await run.run('auto', next);
      assert.equal(answer.messages.at(-2).content, next);
      const done = answer.messages.at(-1);
      assert.equal(done.runStatus, 'completed', done.content);
      assert.deepEqual(
        done.toolCalls.map((c) => c.name),
        ['export_office_document']
      );
      const [file] = done.artifacts;
      const view = await readPresentation(file, fs.readFileSync(file));
      assert.equal(view.slides.length, total);
    }
  });
  test('6. a bare topic with a page count and agenda keeps the page contract through retry and export', async ({
    browser
  }) => {
    const workspace = folder();
    const topic = '应届生面试准备，共5页，讲清自我介绍、项目举例和如何反问面试官。';
    const plan = [
      ['自我介绍', '从申请岗位要求中选出一项能力。', '用自己的具体工作说明这项能力。'],
      ['项目举例', '区分团队目标和自己的职责。', '讲清做过的决定及验证办法。'],
      ['反问面试官', '请对方举例说明岗位的主要挑战。', '根据回答追问协作与反馈方式。'],
      ['模拟练习', '请同学听完后复述你的主要贡献。', '把对方听不懂的术语换成具体动作。']
    ];
    const response = (items) => draft(items).replace('照片备份与恢复', '应届生面试准备');
    const task = orchestrate(
      browser,
      [
        (messages, tools) => {
          assert.equal(tools.length, 0);
          assert(messages.some((m) => m.content.includes('共 5 页')));
          assert.match(messages.at(-1).content, /自我介绍、项目举例和如何反问面试官/);
          assert.deepEqual(
            messages
              .at(-1)
              .content.split('\n')
              .filter((line) => line.startsWith('## ')),
            ['## 自我介绍', '## 项目举例', '## 反问面试官', '## 常见问题']
          );
          return response(plan).replace('反问面试官', '候选人提问');
        },
        (messages, tools) => {
          assert.equal(tools.length, 0);
          assert.match(messages.at(-1).content, /缺少.*反问面试官/);
          assert.deepEqual(fs.readdirSync(workspace), []);
          return response(plan);
        }
      ],
      { workspace }
    );
    const ask = (await task.run('auto', '帮我写一个PPT')).messages.at(-1);
    assert.match(ask.content, /主题/);
    const result = (await task.run('auto', topic)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(
      result.toolCalls.map((t) => t.name),
      ['export_office_document']
    );
    const file = result.artifacts[0];
    const actual = await readPresentation(file, fs.readFileSync(file));
    assert.equal(actual.slides.length, 5);
    assert.deepEqual(
      actual.slides.slice(1).map((s) => s.paragraphs[0]),
      plan.map((p) => p[0])
    );
    assert.deepEqual(fs.readdirSync(workspace), [path.basename(file)]);
  });
  test('6. a short topic draft requests only missing agenda pages and keeps the original cover and notes', async ({
    browser
  }) => {
    const plan = [
      ['书籍分类', '查看书脊上的分类标签。', '将同一主题的书集中摆放。'],
      ['借阅登记', '先将书号写在借阅卡上。', '登记借出日期并核对记录。'],
      ['归还整理', '核对书号和登记卡上的信息。', '按分类标签把书放回原位。'],
      ['常见问题', '查不到书时先核对借阅卡。', '查阅归还记录再检查书架。']
    ];
    const original = draft(plan).replace('照片备份与恢复', '社区图书角');
    const parts = original.split(/(?=^## )/mu);
    for (const omitted of [[4], [1, 3], [2, 3, 4]]) {
      const workspace = folder();
      const task = orchestrate(
        browser,
        [
          parts.filter((_, i) => !omitted.includes(i)).join(''),
          (messages, tools) => {
            assert.deepEqual(tools, []);
            assert.deepEqual(fs.readdirSync(workspace), []);
            const request = messages.at(-1).content;
            assert.deepEqual(
              Array.from(request.matchAll(/第 (\d+) 页「([^」]+)」/gu), (m) => [Number(m[1]), m[2]]),
              omitted.map((index) => [index + 1, plan[index - 1][0]])
            );
            // A full response cannot substitute a different heading or rewrite retained slides.
            return parts
              .map((part, index) => (omitted.includes(index) ? part : part.split('\n')[0] + '\n- 不应写入\n'))
              .join('');
          }
        ],
        { workspace }
      );
      await task.run('auto', '帮我写一个PPT');
      const result = (
        await task.run('auto', '社区图书角，共5页，讲清书籍分类、借阅登记和如何归还整理。')
      ).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.deepEqual(
        result.toolCalls.map((c) => c.name),
        ['export_office_document']
      );
      const [file] = result.artifacts;
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      assert.equal(slides[0].paragraphs[0], '社区图书角');
      assert.deepEqual(
        slides.slice(1).map((s) => s.paragraphs.slice(0, 3)),
        plan
      );
      assert(slides.slice(1).every((page, i) => page.notes.includes(notes[i])));
      assert.deepEqual(fs.readdirSync(workspace), [path.basename(file)]);
    }
  });
  test('6. agenda gaps require an ordered match and never bypass page checks', async ({ browser }) => {
    const locked = '给摄影师制作 4 页 PPT，讲清整理原片、恢复演练和交付检查。';
    const [cover, first, middle, last] = draft([
      ['整理原片', '将照片按拍摄日期归档。', '确认原片和副本分开存放。'],
      ['恢复演练', '从备份中选择样本。', '打开还原的副本核对图层。'],
      ['交付检查', '逐张核对导出文件。', '请接收人确认目录可用。']
    ]).split(/(?=^## )/mu);
    for (const incomplete of [
      last + '\n' + first,
      first + first,
      first + last.replace('交付检查', '不同内容')
    ]) {
      const task = orchestrate(
        browser,
        [
          cover + incomplete,
          (messages) => {
            assert.match(messages.at(-1).content, /重新输出完整文稿/);
            return cover + first + middle + last;
          }
        ],
        { workspace: folder() }
      );
      const result = (await task.run('auto', locked)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
    }
    for (const wrong of [
      middle.replace('## 恢复演练', '## 第 4 页：恢复演练'),
      middle + middle,
      middle.replace('从备份中选择样本。', '拔掉电源测试硬盘。'),
      last
    ]) {
      const workspace = folder();
      const task = orchestrate(browser, [cover + first + last, wrong, wrong], { workspace });
      const result = (await task.run('auto', locked)).messages.at(-1);
      assert.notEqual(result.runStatus, 'completed');
      assert(!result.artifacts?.length);
      assert(!result.toolCalls?.length);
      assert.deepEqual(fs.readdirSync(workspace), []);
    }
  });
  test('6. a topic question cannot silently bind a later chat, an inherited question, commands or a cancelled task', async ({
    browser
  }) => {
    const workspace = folder();
    const run = orchestrate(browser, ['你好。'], { workspace });
    const state = await run.run('auto', '帮我写个PPT');
    const pair = state.messages.slice(-2);
    const [first, reply] = pair;
    const topic = '光合作用';
    assert.match(presentationBrief(pair, topic).prompt, /光合作用/);
    for (const details of [
      '产品设计，共五页，包含用户研究、原型验证和设计交付。',
      '5页，光合作用，介绍阳光、水和空气的作用。',
      '面试准备，讲清自我介绍、项目举例和如何反问面试官，共 5 页。'
    ]) {
      const command = presentationBrief(pair, details);
      assert.match(command?.prompt ?? '', /5 页的 PPT/, details);
      assert.equal(
        presentationRequest(command.prompt, { outputs: [], minimumOutputs: 0, effects: [], preserve: [] })
          ?.count,
        5
      );
    }
    assert.equal(presentationBrief([first, { ...reply, inherited: true }], topic), undefined);
    assert.equal(presentationBrief([{ ...first, id: 'different' }, reply], topic), undefined);
    assert.equal(presentationBrief([first, { ...reply, presentationTopicFor: undefined }], topic), undefined);
    for (const later of [
      '不要做了',
      '换个话题',
      '暂停',
      '你好',
      '现在几点了',
      '你会画图吗',
      '写一封信',
      '打开文件夹',
      '删除文件',
      '把它发给小明',
      '算一下二加二',
      '先给我一个大纲',
      '取消',
      '停止',
      '不需要了',
      '谢谢',
      '主题是什么？',
      'How are you?',
      '帮我做个表格',
      '产品培训，5页，讲清拍照技巧，然后发给同事',
      '产品培训，共5页，先别做',
      '产品培训，5页，讲清参数，另外做一个表格',
      '你好吗，5页，说明步骤',
      '课程作业，5页，讲清要求并删除文件'
    ]) {
      assert.equal(presentationBrief(pair, later), undefined, later);
    }
    const chat = await run.run('auto', '你好');
    assert.equal(chat.messages.at(-1).runStatus, 'answered');
    assert.equal(presentationBrief(chat.messages, topic), undefined);
    assert.deepEqual(fs.readdirSync(workspace), []);
  });
  test('6. an extra short section fits alongside a neighbor without losing headings, bullets or notes', async ({
    browser
  }) => {
    const workspace = folder();
    const run = orchestrate(browser, [draft()], { workspace });
    await run.run('auto', '帮我写个 PPT');
    const done = (await run.run('auto', '给摄影师讲照片备份，5 页，附演讲备注。')).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.equal(done.toolCalls.length, 1);
    const [file] = done.artifacts;
    const view = await readPresentation(file, fs.readFileSync(file));
    assert.equal(view.slides.length, 5);
    for (const [i, [title, ...points]] of pages.entries()) {
      const page = view.slides.find((s) => s.paragraphs[0]?.includes(title));
      assert(page, title);
      for (const point of points) assert(page.paragraphs.includes(point), point);
      assert(page.notes.includes(notes[i]));
    }
    const locked = '给摄影师制作 5 页 PPT，讲清本地与云端、恢复演练、交付前的检查和下一步行动，附演讲备注。';
    const fixed = orchestrate(browser, [draft(), draft(pages.slice(1))], { workspace: folder() });
    const answer = (await fixed.run('auto', locked)).messages.at(-1);
    assert.equal(answer.runStatus, 'completed', answer.content);
    const [out] = answer.artifacts;
    const exact = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      exact.slides.slice(1).map((p) => p.paragraphs[0]),
      pages.slice(1).map((p) => p[0])
    );
  });
  test('6. neighboring sections can share one statement without merging separate steps or dropping any notes', async ({
    browser
  }) => {
    const common = '定期更换存储介质防止物理损坏。';
    const sections = [
      ['本地备份的方式与限制', '在离线硬盘中保留原文件。', common, '设备故障时需要异地副本。'],
      ['云端备份的成本与限制', '在服务器上保留数据副本。', common, '云端账号需要定期核对权限。'],
      ['本地与云端备份的对比分析', '本地硬盘离线可读。', '云端更适合跨设备协作。', '定期检查副本的可用性。'],
      pages[2],
      pages[3]
    ];
    const make = async (items, extra = '') => {
      const run = orchestrate(browser, [draft(items)], { workspace: folder() });
      const result = (
        await run.run(
          'auto',
          '给摄影师做一份 5 页照片备份 PPT，对比本地与云端，讲清恢复演练的步骤和交付检查清单，附演讲备注。' +
            extra
        )
      ).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const [file] = result.artifacts;
      return (await readPresentation(file, fs.readFileSync(file))).slides;
    };
    const view = await make(sections);
    assert.equal(view.length, 5);
    const together = view[1];
    assert(together.paragraphs[0].includes(sections[0][0]));
    assert(together.paragraphs[0].includes(sections[1][0]));
    assert(together.notes.includes(notes[0]) && together.notes.includes(notes[1]));
    assert.deepEqual(together.paragraphs.slice(1, -1), [
      ...new Set(sections.slice(0, 2).flatMap((page) => page.slice(1)))
    ]);
    const kept = await make(sections, '保留各节中的相同提醒。');
    assert.equal(kept.flatMap((s) => s.paragraphs).filter((s) => s === common).length, 2);
    const ordered = structuredClone(sections);
    ordered[0][0] = '本地备份操作步骤';
    ordered[1][0] = '云端备份操作步骤';
    const sequence = await make(ordered);
    assert.equal(sequence.flatMap((s) => s.paragraphs).filter((s) => s === common).length, 2);
    const distinct = structuredClone(sections);
    distinct[1][2] = '不要定期更换存储介质防止物理损坏。';
    const opposite = (await make(distinct)).flatMap((s) => s.paragraphs);
    assert(opposite.includes(common) && opposite.includes(distinct[1][2]));
  });

  test('6. mixed-script body copy preserves words and balances the final line on the requested page', async ({
    browser
  }) => {
    const workspace = folder();
    const paragraph = [
      '优化服务窗口，把 A-01 至 A-08 的历史记录与新版清单逐条核对。',
      'Preserve the source workbook, formulas and notes when reopening a draft.',
      '指标口径保持一致，分别列出第一季度与第二季度的客户反馈数量。',
      '提问前整理资料来源、负责人、复核日期和上次确认的业务范围。',
      '在旧版客户端和新版网页各跑一遍，保留对应的验收记录。'
    ].join(' ');
    const note = '以保存在本地的工作簿为准。';
    const data = {
      title: '验收说明',
      format: 'pptx',
      outputPath: '验收说明.pptx',
      slides: [{ title: '复核要点', bullets: [paragraph], notes: note }]
    };
    const job = orchestrate(browser, [[['export_office_document', data]], '已生成演示文稿。'], { workspace });
    const result = (
      await job.orchestrator.sendMessage({
        sessionId: job.session.id,
        prompt: '制作一份 2 页的验收说明 PPT。',
        mode: 'auto',
        sourceContext: '验收资料。'
      })
    ).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const [file] = result.artifacts;
    const deck = await readPresentation(file, fs.readFileSync(file));
    assert.equal(deck.slides.length, 2);
    const body = deck.slides[1];
    const lines = body.blocks
      .filter((block) => block.text)
      .slice(1, -1)
      .flatMap((block) => block.text.split('\n'));
    assert.equal(body.notes.trim(), note);
    assert.equal(lines.length, 5);
    assert.equal(lines.join('').replace(/\s+/gu, ''), paragraph.replace(/\s+/gu, ''));
    assert(lines.some((line) => line.includes('source workbook')));
    assert(lines.every((line) => !/^\p{P}/u.test(line)));
    assert(
      lines.every(
        (line) => Array.from(line).reduce((n, c) => n + (c.codePointAt(0) > 0x2e7f ? 2 : 1), 0) <= 76
      )
    );
    assert(lines.at(-1).length >= 20);
  });
  test('6. counted subject headings respect the steps in a free draft and protect named methods', async ({
    browser
  }) => {
    const steps = draft(
      pages.map(([name, ...points], i) => ['第' + '一二三四五'[i] + '步：' + name, ...points])
    ).replace('照片备份与恢复', '照片备份六步法');
    for (const [body, brief, title] of [
      [steps, '讲如何备份照片', '照片备份'],
      [steps, '讲照片备份六步法', '照片备份六步法'],
      [steps.replace(/第.步：/gu, ''), '讲如何备份照片', '照片备份'],
      [steps.replace('第五步：', '小结：'), '讲如何备份照片', '照片备份'],
      [steps.replace('由接收人', '第六步：由接收人'), '讲如何备份照片', '照片备份六步法'],
      [steps, '介绍照片备份6步法', '照片备份六步法']
    ]) {
      const task = orchestrate(browser, [body], { workspace: folder() });
      const result = (await task.run('auto', '做一份6页PPT，' + brief)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.equal(result.toolCalls[0].args.title, title);
    }
  });
  test('6. counted subject headings never count the cover as an extra step in a fixed agenda', async ({
    browser
  }) => {
    const brief = '做个 5 页的文件管理 PPT，讲清目录分层、文件命名、版本区分和交接检查。';
    const sections = ['目录分层', '文件命名', '版本区分', '交接检查'];
    for (const [title, expected, instruction] of [
      ['设计师文件管理五步法', '设计师文件管理', brief],
      ['设计师文件管理四步法', '设计师文件管理四步法', brief],
      ['设计师文件管理五步法', '设计师文件管理五步法', brief + '标题为《设计师文件管理五步法》。']
    ]) {
      const workspace = folder();
      const text = draft(sections.map((heading, i) => [heading, ...pages[i].slice(1)])).replace(
        '照片备份与恢复',
        title
      );
      const task = orchestrate(
        browser,
        [
          (messages, tools) => {
            assert.equal(tools.length, 0);
            assert.deepEqual(
              messages
                .at(-1)
                .content.split('\n')
                .filter((line) => line.startsWith('## ')),
              sections.map((heading) => '## ' + heading)
            );
            return text;
          }
        ],
        { workspace }
      );
      const result = (await task.run('auto', instruction)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const [file] = result.artifacts;
      assert.equal(path.basename(file), expected + '.pptx');
      const view = await readPresentation(file, fs.readFileSync(file));
      assert.deepEqual(
        view.slides.map((p) => p.paragraphs[0]),
        [expected, ...sections]
      );
    }
  });
  test('6. counted subject nouns do not become inputs or destination paths', () => {
    const req = { outputs: [], minimumOutputs: 0, effects: [], preserve: [] };
    for (const brief of [
      '给刚入职的设计师做一个 5 页的文件管理 PPT，讲清目录分层、文件命名、版本区分和交接检查。',
      '写一份五页的报告写作幻灯片，讲清目录结构。',
      '做一套 5 页的文档排版 PowerPoint',
      '做一个 PPT 帮新人整理文件，5 页，讲清版本管理。',
      '做一份 PPT，讲讲如何整理档案，共 5 页。',
      'Make a 5-slide presentation on file management.'
    ]) {
      assert.equal(exactPresentationPages(brief), 5, brief);
      assert.equal(presentationRequest(brief, req)?.count, 5, brief);
    }
    for (const source of [
      '把 5 页的文件做成 PPT',
      '用 5 页的报告写一个 PPT',
      '根据 5 页资料生成 PPT',
      '参考 5 页的文档设计一套幻灯片',
      '做一个 PPT，介绍这本 5 页的说明书',
      '将 5 页 PDF 转为 PowerPoint 演示文稿'
    ]) {
      assert.equal(exactPresentationPages(source), undefined, source);
      assert.equal(presentationRequest(source, req), undefined, source);
    }
    for (const suffix of ['保存到桌面', '放在项目目录', '另存为指定路径', '放到当前目录下', '写入下载目录']) {
      assert.equal(presentationRequest('做个文件管理 PPT，' + suffix, req), undefined, suffix);
    }
    for (const brief of [
      '制作 4 到 6 页 PPT',
      '做 5 页 PPT，不含封面',
      '做 PPT，第 5 页讲数据',
      '制作至少五页 PPT'
    ])
      assert.equal(exactPresentationPages(brief), undefined, brief);
    assert.equal(exactPresentationPages('把 12 页报告整理成 5 页的培训 PPT'), 5);
    assert.equal(exactPresentationPages('根据 5 页资料生成 3 页 PPT'), 3);
    assert(presentationRequest('帮我写个 PPT，讲讲如何带好第一次读书会。', req));
    assert.equal(presentationRequest('讲讲如何写个 PPT', req), undefined);
  });
  test('6. physical total excludes a duplicate cover and uses the published file after reflow', async ({
    browser
  }) => {
    const workspace = folder();
    const outputPath = '备份与恢复.pptx';
    const destination = path.join(workspace, outputPath);
    const body = [{ title: '恢复演练', bullets: Array.from({ length: 12 }, (_, i) => '要点 ' + i) }];
    const call = (slides) => [
      ['export_office_document', { format: 'pptx', outputPath, title: '备份与恢复', slides }]
    ];
    const job = orchestrate(
      browser,
      [
        call([{ title: '封面', bullets: ['备份与恢复'] }, ...body]),
        () => {
          assert(!fs.existsSync(destination));
          return call(body);
        },
        '已生成 PPT《备份与恢复》，共 2 页。正文共 2 页，第 2 页是恢复演练。'
      ],
      { workspace }
    );
    const result = (
      await job.orchestrator.sendMessage({
        sessionId: job.session.id,
        prompt: '帮我写个 PPT，讲讲如何备份与恢复。',
        mode: 'auto',
        sourceContext: '任务附带的授权来源。'
      })
    ).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.match(result.toolCalls[0].result, /封面会自动生成/);
    assert.match(result.toolCalls[1].result, /含封面共 3 页/);
    assert.match(result.content, /共 3 页。正文共 2 页，第 2 页/);
    const view = await readPresentation(destination, fs.readFileSync(destination));
    assert.equal(view.slides.length, 3);
    assert.deepEqual(
      fs.readdirSync(workspace).filter((name) => name.endsWith('.pptx')),
      [outputPath]
    );
  });
  test('6. general tool turns count the cover and every physical page before publishing', async ({
    browser
  }) => {
    for (const version of ['extra', 'wrap']) {
      const workspace = folder();
      const destination = path.join(workspace, '计划.pptx');
      const body = pages.slice(0, 2).map(([title, ...bullets]) => ({ title, bullets }));
      const wrong =
        version === 'extra'
          ? [...body, { title: '多余页', bullets: ['不应交付'] }]
          : [{ title: '被拆开的正文', bullets: Array.from({ length: 14 }, (_, i) => '要点 ' + i) }, body[1]];
      const call = (slides) => [
        ['export_office_document', { format: 'pptx', outputPath: '计划.pptx', title: '交付计划', slides }]
      ];
      const task = orchestrate(
        browser,
        [
          call(wrong),
          () => {
            assert(!fs.existsSync(destination), 'no provisional file before retry');
            return call(body);
          },
          '已生成 2 页 PPT，共 2 页。第 2 页有正文。'
        ],
        { workspace }
      );
      const result = (
        await task.orchestrator.sendMessage({
          sessionId: task.session.id,
          prompt: version === 'extra' ? '制作一份 3 页的文件管理 PPT。' : '制作一份 3 页的交付计划 PPT。',
          mode: 'auto',
          sourceContext: '任务附带的授权来源。'
        })
      ).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.match(result.toolCalls[0].result, /要求共 3 页.*4 页/);
      assert.match(result.content, /已生成 3 页 PPT，共 3 页。第 2 页有正文/);
      assert.equal(result.artifacts.length, 1);
      const view = await readPresentation(destination, fs.readFileSync(destination));
      assert.equal(view.slides.length, 3);
    }
  });
  test('6. meaningful layouts survive PowerPoint readback, chat preview and title edits without flattening content', async ({
    browser
  }) => {
    const run = orchestrate(browser, [draft()], { workspace: folder() });
    const result = (await run.run('auto', prompt)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const [file] = result.artifacts;
    const original = fs.readFileSync(file);
    const view = await readPresentation(file, original);
    assert.equal(view.slides.length, 6);
    assert(view.slides.every((slide) => !slide.textOnly));
    const [cover, focus, comparison, processPage, checklist, closing] = view.slides;
    const text = (slide) => slide.blocks.filter((b) => b.text);
    for (const [i, page] of pages.entries()) {
      const slide = view.slides[i + 1];
      assert.deepEqual(slide.paragraphs, [...page, String(i + 2).padStart(2, '0')]);
      assert.equal(slide.notes.trim(), notes[i]);
    }
    assert(
      cover.blocks.some((b) => b.geometry === 'ellipse' && b.background),
      'native cover illustration'
    );
    assert(
      text(focus)[1].x + text(focus)[1].width < text(focus)[2].x,
      'separate thesis and supporting facts'
    );
    const [left, right] = text(comparison).slice(1);
    assert(left.x + left.width < right.x && Math.abs(left.y - right.y) < 0.001);
    const steps = text(processPage).slice(1, -1);
    assert.equal(new Set(steps.map((b) => b.x)).size, 3);
    assert.equal(new Set(steps.map((b) => b.y)).size, 1);
    assert.equal(processPage.blocks.filter((b) => b.geometry === 'chevron').length, 2);
    assert.equal(
      new Set(
        text(checklist)
          .slice(1, -1)
          .map((b) => b.y)
      ).size,
      3
    );
    assert.notEqual(closing.background, checklist.background);
    const zip = await JSZip.loadAsync(original);
    assert(!Object.keys(zip.files).some((name) => /^ppt\/media\/.+/.test(name)));
    const longTitle = '用备用设备进行现场还原和复核，确认色彩配置、原始图层和拍摄日期均保持完整';
    const edit = (await run.run('auto', '把第 4 页的标题改为「' + longTitle + '」')).messages.at(-1);
    assert.equal(edit.runStatus, 'completed', edit.content);
    const [out] = edit.artifacts;
    const revised = await readPresentation(out, fs.readFileSync(out));
    assert.equal(revised.slides[3].paragraphs[0], longTitle);
    assert(
      text(revised.slides[3])[0].size < text(processPage)[0].size,
      'resize when a long heading replaces a short title'
    );
    assert.deepEqual(
      revised.slides[3].blocks.filter((b) => !b.text),
      processPage.blocks.filter((b) => !b.text)
    );
    assert.equal(revised.slides[3].notes, processPage.notes);
    assert(fs.readFileSync(file).equals(original));
  });
  test('6. explicit sections guide writing and a missing topic or unsupported note triggers repair', async ({
    browser
  }) => {
    const goal =
      '为摄影师制作一份 5 页的 PPT，解释如何备份拍摄素材，讲清本地与云端、恢复演练、交付前的检查和下一步行动，包含演讲者备注。';
    const good = draft(pages.slice(1));
    const wrong = good.replace('## 恢复演练流程', '## 选择器材');
    const noisy = good.replace('> ' + notes[0], '> 已恢复 95% 的资料。');
    const run = orchestrate(
      browser,
      [
        (messages) => {
          assert.match(
            messages.at(-1).content,
            /## 本地与云端\n## 恢复演练\n## 交付前的检查\n## 下一步行动/u
          );
          return wrong;
        },
        (messages) => {
          assert.match(messages.at(-1).content, /第 3 页.*恢复演练/u);
          return noisy;
        },
        (messages) => {
          assert.match(messages.at(-1).content, /第 2 页.*备注.*依据/u);
          return good;
        }
      ],
      { workspace: folder() }
    );
    const result = (await run.run('auto', goal)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.deepEqual(
      result.toolCalls.map((call) => call.name),
      ['export_office_document']
    );
    const [out] = result.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.equal(view.slides.length, 5);
    assert.equal(view.slides[2].paragraphs[0], '恢复演练流程');
    assert(!JSON.stringify(view).includes('95%'));
  });
  test('6. repair an unsupported metric on its own page and recheck the combined deck', async ({
    browser
  }) => {
    const goal = '制作一份 5 页 PPT，讲清本地与云端、恢复演练、交付前的检查和下一步行动，包含演讲者备注。';
    const good = draft(pages.slice(1));
    const wrong = good.replace(pages[2][1], '已恢复 95% 的资料。').replace(pages[2][2], '第二轮提升了 20%。');
    for (const note of ['使用副本核对结果，切勿断电测试。', '先在测试目录中还原副本。']) {
      const run = orchestrate(
        browser,
        [
          wrong,
          (messages) => {
            assert.match(messages.at(-1).content, /只重写第 3 页.*恢复演练/u);
            assert.doesNotMatch(messages.at(-1).content, /95%/);
            return ['## 恢复演练', '- 先选出备份样本。', '- 再恢复至空白目录核对文件。', '> ' + note].join(
              '\n'
            );
          }
        ],
        { workspace: folder() }
      );
      const result = (await run.run('auto', goal)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      const [out] = result.artifacts;
      const view = await readPresentation(out, fs.readFileSync(out));
      assert.equal(view.slides.length, 5);
      assert.equal(view.slides[2].paragraphs[1], '先选出备份样本。');
      assert.equal(view.slides[1].paragraphs[1], pages[1][1]);
      assert.equal(view.slides[4].paragraphs[1], pages[4][1]);
      assert(!JSON.stringify(view).includes('95%'));
    }
  });
  test('6. copied writing instructions are repaired before export but source text is retained', async ({
    browser
  }) => {
    const copied = '用自然的短句，每条要点只讲一件事，保留标点和停顿。';
    const revised = draft().replace(pages[0][1], copied);
    for (const [request, auth] of [
      [prompt, false],
      [prompt + '演讲中要讲解“' + copied + '”', true]
    ]) {
      let attempts = 0;
      const run = orchestrate(
        browser,
        [
          (messages) => {
            assert(messages.some((m) => m.content.includes(copied)));
            attempts++;
            return revised;
          },
          (messages) => {
            attempts++;
            assert.match(messages.at(-1).content, /第 2 页.*写作要求/);
            return draft();
          }
        ],
        { workspace: folder() }
      );
      const done = (await run.run('auto', request)).messages.at(-1);
      assert.equal(done.runStatus, 'completed', done.content);
      assert.equal(attempts, auth ? 1 : 2);
      const [file] = done.artifacts;
      const view = await readPresentation(file, fs.readFileSync(file));
      assert.equal(view.slides[1].paragraphs.includes(copied), auth);
    }
  });
  test('6. recover common list markers and only retain grounded detail on a retry', async ({ browser }) => {
    const original = draft().replaceAll('- ', '– ').replaceAll('> ', '- **演讲者备注：** ');
    const retry = original
      .replace(pages[0][1], '在 7 天内检查全部操作记录。')
      .replace(notes[4], '最近通过率已经达到 96%。');
    const run = orchestrate(browser, ['# 无正文', retry], { workspace: folder() });
    const done = (await run.run('auto', prompt)).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    const [file] = done.artifacts;
    const view = await readPresentation(file, fs.readFileSync(file));
    assert(!JSON.stringify(view).includes('7 天内'));
    assert(!JSON.stringify(view).includes('96%'));
    assert.equal(view.slides[1].notes, notes[0]);
    assert(view.slides[5].notes.includes(pages[4].at(-1)));
    assert.deepEqual(view.slides[5].paragraphs.slice(1, -1), pages[4].slice(1, 3));
    const incomplete = retry.replace(notes[1], '成本节省 80%。');
    const weak = orchestrate(browser, Array(3).fill(incomplete), { workspace: folder() });
    const failure = (await weak.run('auto', prompt)).messages.at(-1);
    assert.notEqual(failure.runStatus, 'completed');
    assert(!failure.artifacts?.length);
  });
  test('6. missing notes are collected together, keyed by actual page and merged without rewriting the deck', async ({
    browser
  }) => {
    const bad = draft()
      .replace(notes[1], '成本节省 80%。')
      .replace('> ' + notes[2], '')
      .replace(notes[4], '这次耗时 10 分钟。');
    const run = orchestrate(
      browser,
      [
        bad,
        (messages, tools) => {
          assert.equal(tools.length, 0);
          const job = messages.at(-1).content;
          for (const n of [3, 4, 6]) {
            assert(job.includes('第 ' + n + ' 页'));
            assert(job.includes(pages[n - 2][0]));
            assert(job.includes(pages[n - 2][1]));
          }
          assert.deepEqual(job.split('\n').slice(-3), ['第 3 页：', '第 4 页：', '第 6 页：']);
          assert.doesNotMatch(job, /80%|10 分钟|第 5 页|第 2 页|重新输出完整/);
          return ['第 6 页：' + notes[4], '第 3 页：' + notes[1], '第 4 页：' + notes[2]].join('\n');
        }
      ],
      { workspace: folder() }
    );
    const done = (await run.run('auto', prompt)).messages.at(-1);
    assert.equal(done.runStatus, 'completed', done.content);
    assert.deepEqual(
      done.toolCalls.map((c) => c.name),
      ['export_office_document']
    );
    const [out] = done.artifacts;
    const file = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      file.slides.slice(1).map((p) => p.notes),
      notes
    );
    assert.deepEqual(
      file.slides.slice(1).map((p) => p.paragraphs.slice(0, -1)),
      pages
    );
    assert(run.phases.some((p) => p.statusText?.includes('补写') && p.statusText.includes('备注')));
  });

  test('6. follow-up narration distinguishes an example count from a user-supplied eligibility rule', async ({
    browser
  }) => {
    const rule = '当完成三项独立任务且无重大错误时启动初步复核。';
    const madeUp = '完成 3 次演练后才能上岗。';
    const initial = draft().replace(pages[0][3], rule).replace(notes[2], madeUp);
    for (const supplied of [false, true]) {
      const extra = supplied
        ? rule + madeUp
        : '举例说明三项独立任务和 3 次演练的区别。完成 3 次演练后仍不允许上岗。';
      const task = orchestrate(browser, [initial, '第 4 页：' + notes[2]], { workspace: folder() });
      const reply = (await task.run('auto', prompt + extra)).messages.at(-1);
      assert.equal(reply.runStatus, 'completed', reply.content);
      const [file] = reply.artifacts;
      const { slides } = await readPresentation(file, fs.readFileSync(file));
      assert.equal(slides[1].paragraphs.includes(rule), supplied);
      assert.equal(slides[3].notes, supplied ? madeUp : notes[2]);
    }
  });

  test('6. repair invented time and age cutoffs in the notes without losing a supplied duration', async ({
    browser
  }) => {
    const approved = '请用十五分钟演示恢复流程。';
    const initial = draft()
      .replace(notes[0], approved)
      .replace(notes[1], '停留超过五分钟后再分类。')
      .replace(notes[2], '要求提前一周完成演练。')
      .replace(notes[3], '把用户按 18 至 35 岁分组。')
      .replace(pages[4][3], '只核对 35 岁以上用户的记录。');
    const task = orchestrate(
      browser,
      [
        initial,
        (messages, tools) => {
          assert.equal(tools.length, 0);
          const request = messages.at(-1).content;
          assert.deepEqual(request.split('\n').slice(-3), ['第 3 页：', '第 4 页：', '第 5 页：']);
          assert.doesNotMatch(request, /第 2 页|第 6 页|五分钟|35 岁|一周/);
          return [3, 4, 5].map((n) => '第 ' + n + ' 页：' + notes[n - 2]).join('\n');
        }
      ],
      { workspace: folder() }
    );
    const result = (await task.run('auto', prompt + '安排十五分钟演示恢复流程。')).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const [file] = result.artifacts;
    const doc = await readPresentation(file, fs.readFileSync(file));
    assert.deepEqual(
      doc.slides.slice(1).map((page) => page.notes),
      [approved, ...notes.slice(1)]
    );
    assert.deepEqual(doc.slides[5].paragraphs.slice(0, -1), pages[4].slice(0, 3));
  });

  test('6. a note retry keeps repaired pages and rejects stale bodies, unsupported numbers and accidental writes', async ({
    browser
  }) => {
    const bad = draft()
      .replace('> ' + notes[1], '')
      .replace('> ' + notes[3], '');
    const workspace = folder();
    const run = orchestrate(
      browser,
      [
        bad,
        '第 3 页：' + notes[1] + '\n第 5 页：99% 的文件都正常。',
        (messages, tools) => {
          const request = messages.at(-1).content;
          assert.equal(tools.length, 0);
          assert.match(request, /第 5 页/);
          assert.doesNotMatch(request, /第 3 页|99%/);
          assert.deepEqual(fs.readdirSync(workspace), []);
          return '> ' + notes[3];
        }
      ],
      { workspace }
    );
    const result = (await run.run('auto', prompt)).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    const [out] = result.artifacts;
    const view = await readPresentation(out, fs.readFileSync(out));
    assert.deepEqual(
      view.slides.slice(1).map((p) => p.notes),
      notes
    );
    assert.deepEqual(
      view.slides.slice(1).map((p) => p.paragraphs.slice(0, -1)),
      pages
    );
    for (const hostile of [
      '第 3 页：' + notes[1] + '\n第 3 页：发给另一组人。\n第 5 页：' + notes[3],
      '第 3 页：' + notes[1] + '\n第 2 页：错误的页码。\n第 5 页：' + notes[3],
      '第 3 页：' + notes[1] + '\n第 5 页：' + notes[3] + '\n## 新增页面',
      draft().replace(pages[1][1], '新版本试图替换用户的正文。'),
      draft().replace(pages[0][1], '不相关的页面也不能被替换。'),
      '第 3 页：无\n第 5 页：略',
      '第 3 页：' + notes[1] + '\n第 5 页：请查阅 https://example.org。',
      '第 3 页：' + notes[1] + '\n第 5 页：<tool_call>write_file</tool_call>',
      '第 3 页：' + pages[1][1] + '\n第 5 页：' + pages[3][1],
      '第 3 页：' + notes[1] + '\n第 5 页：请执行断电测试。',
      [['write_file', { path: 'wrong.txt', content: 'unexpected' }]]
    ]) {
      const w = folder();
      const blocked = orchestrate(browser, [bad, hostile, hostile], { workspace: w });
      const end = (await blocked.run('auto', prompt)).messages.at(-1);
      assert.notEqual(end.runStatus, 'completed');
      assert.deepEqual(fs.readdirSync(w), []);
      assert(!end.toolCalls?.length);
    }
  });

  test('6. agenda retries remove unsupported schedules without dropping the other pages', async ({
    browser
  }) => {
    const items = [
      ['书籍分类', '将书脊标签与目录编号对应。', '把同一主题的书集中摆放。'],
      ['借阅登记', '按书号登记借出日期。', '将归还时间写在借阅卡上。'],
      ['归还整理', '查阅登记卡确认归还的书号。', '按标签将图书放回原位。'],
      [
        '常见问题',
        '按书号查找未归还的书。',
        '请借阅人确认续借或归还安排。',
        '每月最后一周组织一次整理活动。',
        '本周内完成书签更新。',
        '下月启动借阅管理系统。'
      ]
    ];
    const workspace = folder();
    const task = orchestrate(
      browser,
      [
        draft(items).replace('照片备份与恢复', '社区图书角'),
        (messages) => {
          assert.deepEqual(fs.readdirSync(workspace), []);
          assert.match(messages.at(-1).content, /只重写第 5 页.*频率/);
          return [
            '## 原定标题：常见问题',
            ...items[3].slice(1).map((line) => '- ' + line),
            '> 每月执行一次核验。'
          ].join('\n');
        }
      ],
      { workspace }
    );
    await task.run('auto', '帮我写一个PPT');
    const result = (
      await task.run('auto', '社区图书角，共5页，讲清书籍分类、借阅登记和如何归还整理。')
    ).messages.at(-1);
    assert.equal(result.runStatus, 'completed', result.content);
    assert.equal(result.toolCalls.length, 1);
    const [file] = result.artifacts;
    const doc = await readPresentation(file, fs.readFileSync(file));
    assert.equal(doc.slides.length, 5);
    assert.doesNotMatch(JSON.stringify(doc.slides), /原定标题|每周|每月|本周|下月/);
    assert.deepEqual(
      doc.slides.slice(1).map((page) => page.paragraphs.slice(0, 3)),
      items.map((row) => row.slice(0, 3))
    );
  });
  test('6. recurring cleanup cannot excuse missing content or discard an explicit schedule', async ({
    browser
  }) => {
    const unsupported = draft().replace(pages[1][1], '每周检查备份是否完整。');
    for (const [request, expected] of [
      [prompt, false],
      [prompt + '每周检查备份是否完整。', true]
    ]) {
      const workspace = folder();
      const task = orchestrate(browser, Array(3).fill(unsupported), { workspace });
      const result = (await task.run('auto', request)).messages.at(-1);
      assert.equal(result.runStatus === 'completed', expected, result.content);
      assert.equal(result.toolCalls.length, expected ? 1 : 0);
      if (!expected) assert.deepEqual(fs.readdirSync(workspace), []);
      else {
        const [file] = result.artifacts;
        const { slides } = await readPresentation(file, fs.readFileSync(file));
        assert(slides[2].paragraphs.includes('每周检查备份是否完整。'));
      }
    }
  });
  test('6. duplicated pages and unsupported deadlines are caught before export with bounded repair', async ({
    browser
  }) => {
    const duplicate = pages.map((p) => [...p]);
    duplicate[3] = [
      duplicate[3][0],
      ...duplicate[0]
        .slice(1)
        .reverse()
        .map((s) => s.replace('。', '！'))
    ];
    for (const [bad, reason] of [
      [draft(duplicate), /重复/],
      [draft().replace('先按项目', '提前一周按项目'), /时限/],
      [draft().replace('先按项目', '每周执行一次核验，每月按项目'), /频率/],
      [draft().replace(pages[0][1], '定期断电测试是验证数据完整性的关键步骤。'), /破坏性/],
      [draft().replace(notes[2], '请演示如何删除原件以验证备份。'), /破坏性/],
      [draft().replace('> ' + notes[0], ''), /备注/]
    ]) {
      let attempts = 0;
      const tryDraft = (messages) => {
        attempts++;
        if (attempts === 1) return bad;
        assert.match(messages.at(-1).content, reason);
        return draft();
      };
      const run = orchestrate(browser, [tryDraft, tryDraft], { workspace: folder() });
      const result = (await run.run('auto', prompt)).messages.at(-1);
      assert.equal(result.runStatus, 'completed', result.content);
      assert.equal(attempts, 2, 'Expected one repair for ' + reason);
      assert.deepEqual(
        result.toolCalls.map((c) => c.name),
        ['export_office_document']
      );
      const [out] = result.artifacts;
      const doc = await readPresentation(out, fs.readFileSync(out));
      assert.deepEqual(doc.slides[4].paragraphs.slice(0, -1), pages[3]);
      assert(!JSON.stringify(doc).includes('提前一周'));
    }
    const run = orchestrate(browser, Array(3).fill(draft(duplicate)), { workspace: folder() });
    const failure = (await run.run('auto', prompt)).messages.at(-1);
    assert.notEqual(failure.runStatus, 'completed');
    assert(!failure.artifacts?.length);
    assert(!failure.toolCalls?.some((c) => c.name === 'export_office_document'));
  });
};
