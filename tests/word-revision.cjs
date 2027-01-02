const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const JSZip = require('jszip');

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const entry = 'word/document.xml';
const mixed =
  '<w:p><w:pPr><w:keepNext/></w:pPr><w:r><w:t>首批交付日期为</w:t></w:r><w:r><w:rPr><w:b/><w:color w:val="134984"/></w:rPr><w:t>4月10日</w:t></w:r><w:r><w:t>，请核对。</w:t></w:r></w:p>';
const cells = (rows) =>
  '<w:tbl>' +
  rows
    .map(
      (row) =>
        '<w:tr>' +
        row.map((text) => '<w:tc><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:tc>').join('') +
        '</w:tr>'
    )
    .join('') +
  '</w:tbl>';
const grid = cells([
  ['仓库', '负责人'],
  ['北仓', '周宁'],
  ['南仓', '周宁']
]);
const sample = mixed + grid + '<w:p><w:r><w:t>确认：甲、乙、甲。</w:t></w:r></w:p>';
const command =
  '请把附件 Word 中的“交付日期为4月10日”改成“交付日期为4月18日”，再把表格中“南仓”这一行的“负责人”从“周宁”改为“陈安”，其他内容和格式不变，另存为 交付修订.docx。';
const person = '把“周宁”改为“陈安”';
const read = (file) => JSZip.loadAsync(fs.readFileSync(file), { checkCRC32: true });
const xml = async (file) => (await read(file)).file(entry).async('string');
module.exports = ({
  test,
  scratch,
  orchestrate,
  officeFixtures,
  wordRequest,
  getSharedUndoLedger,
  patchOfficeFile
}) => {
  async function setup(browser, { body = sample, settings, options } = {}) {
    const data = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'word-edit-')));
    const workspace = path.join(data, 'workspace');
    fs.mkdirSync(workspace);
    const file = path.join(workspace, '原稿.docx');
    const zip = await read((await officeFixtures()).docx);
    zip.file(entry, '<w:document xmlns:w="' + ns + '"><w:body>' + body + '</w:body></w:document>');
    zip.file('word/header1.xml', '<w:hdr xmlns:w="' + ns + '"><w:p><w:r><w:t>周宁</w:t></w:r></w:p></w:hdr>');
    zip.file('word/media/sample.bin', Buffer.from([0, 255, 120, 43, 10]));
    if (settings)
      zip.file('word/settings.xml', '<w:settings xmlns:w="' + ns + '">' + settings + '</w:settings>');
    // Mirror DOCX writers that emit parts directly, without ZIP directories.
    for (const [name, part] of Object.entries(zip.files)) if (part.dir) delete zip.files[name];
    const bytes = await zip.generateAsync({ type: 'nodebuffer' });
    fs.writeFileSync(file, bytes);
    const trial = orchestrate(browser, [], {
      workspace,
      workflowFile: path.join(data, 'workflow.json'),
      ...options
    });
    const send = async (prompt, attachments) =>
      (
        await trial.orchestrator.sendMessage({
          sessionId: trial.session.id,
          prompt,
          mode: 'auto',
          attachments
        })
      ).messages.at(-1);
    return { workspace, file, bytes, send, attach: (prompt) => send(prompt, [file]), trial };
  }
  test('6. Word revision pins a just-generated delivery and refuses an externally changed output', async ({
    browser
  }) => {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(scratch, 'word-created-')));
    const trial = orchestrate(browser, ['# 库存清点\n\n4月18日在南仓集合，携带盘点表。'], { workspace });
    const send = async (text) => (await trial.run('auto', text)).messages.at(-1);
    const created = await send('请写一份《库存清点》通知并保存为 Word。4月18日在南仓集合，携带盘点表。');
    assert.equal(created.runStatus, 'completed', created.content);
    assert.equal(created.wordFiles?.[0].file, created.artifacts[0]);
    const revised = await send('把刚才生成的Word里的“南仓”改为“北仓”');
    assert.equal(revised.runStatus, 'completed', revised.content);
    assert.equal(await xml(revised.artifacts[0]), (await xml(created.artifacts[0])).replace('南仓', '北仓'));
    fs.copyFileSync(created.artifacts[0], revised.artifacts[0]);
    const stale = await send('把“北仓”改为“东仓”');
    assert.equal(stale.runStatus, 'needs_verification', stale.content);
    assert.equal(stale.artifacts, undefined);
  });
  test('6. Word revision preserves mixed formatting, the other row, untouched archive members and undo', async ({
    browser
  }) => {
    const { workspace, file, bytes, attach } = await setup(browser);
    const edited = await attach(command);
    assert.equal(edited.runStatus, 'completed', edited.content);
    assert.equal(edited.requirements.length, 2);
    assert.deepEqual(
      edited.toolCalls.map((c) => c.args.action),
      ['inspect', 'patch']
    );
    const output = path.join(workspace, '交付修订.docx');
    assert.deepEqual(edited.artifacts, [output]);
    const before = await read(file),
      after = await read(output);
    const expected = (await xml(file))
      .replace('4月10日', '4月18日')
      .replace(/周宁(?=<\/w:t><\/w:r><\/w:p><\/w:tc><\/w:tr><\/w:tbl>)/u, '陈安');
    assert.equal(await xml(output), expected);
    assert.deepEqual(Object.keys(after.files).sort(), Object.keys(before.files).sort());
    for (const part of Object.keys(after.files)) {
      if (part !== entry && !after.files[part].dir)
        assert.deepEqual(
          await after.file(part).async('nodebuffer'),
          await before.file(part).async('nodebuffer')
        );
    }
    assert.deepEqual(fs.readFileSync(file), bytes);
    getSharedUndoLedger(path.dirname(workspace)).rollback(edited.undoTransactionIds[0]);
    assert(!fs.existsSync(output));
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
  test('6. Word revision waits on duplicates, accepts an ordinal and follows only the newly sealed copy', async ({
    browser
  }) => {
    const { file, bytes, attach, send, workspace } = await setup(browser);
    const question = await attach(person);
    assert.equal(question.runStatus, 'answered', question.content);
    assert.match(question.wordQuestion.choices[0], /北仓/u);
    assert.match(question.wordQuestion.choices[1], /南仓/u);
    assert.equal(question.artifacts, undefined);
    assert.deepEqual(fs.readdirSync(workspace), ['原稿.docx']);
    const second = await send('第二处');
    assert.equal(second.runStatus, 'completed', second.content);
    const copy = second.artifacts[0];
    const source = await xml(copy);
    assert.equal(source.match(/周宁/gu).length, 1);
    const next = await send('再把刚才的“陈安”换成“何雪”');
    assert.equal(next.runStatus, 'completed', next.content);
    assert.equal(await xml(next.artifacts[0]), source.replace('陈安', '何雪'));
    assert.equal(await xml(copy), source);
    assert.deepEqual(fs.readFileSync(file), bytes);
  });
  test('6. Word revision treats replacements as literal, simultaneous and scoped to original matches', async ({
    browser
  }) => {
    const { attach, file } = await setup(browser);
    const change = await attach('把“甲”全部改为“乙”，再把“乙”改成“甲”，把“请核对”改为“甲&乙<3，按时提交”。');
    assert.equal(change.runStatus, 'completed', change.content);
    assert.equal(
      await xml(change.artifacts[0]),
      (await xml(file)).replace('甲、乙、甲', '乙、甲、乙').replace('请核对', '甲&amp;乙&lt;3，按时提交')
    );
    const question = await attach(person);
    assert.equal(question.wordQuestion.choices.length, 2);
  });
  test('6. Word revision allows explicit full replacement and scoped nonempty paragraphs', async ({
    browser
  }) => {
    const { attach, send } = await setup(browser);
    const first = await attach(person);
    assert.equal(first.wordQuestion.choices.length, 2);
    const second = await send('全部替换');
    assert.equal(second.runStatus, 'completed', second.content);
    assert.equal((await xml(second.artifacts[0])).match(/陈安/gu).length, 2);
    const third = await send('把第二段中的“乙”改为“丙”');
    assert.equal(third.runStatus, 'completed', third.content);
    assert.match(await xml(third.artifacts[0]), /甲、丙、甲/u);
  });
  test('6. Word revision never publishes partial replacements, escapes, overlaps or overwrites', async ({
    browser
  }) => {
    const { workspace, file, bytes, attach } = await setup(browser);
    for (const prompt of [
      command.replace('南仓', '西仓'),
      command.replace('周宁', '王宁'),
      command.replace('交付修订.docx', '原稿.docx'),
      command.replace('交付修订.docx', '../外部.docx'),
      command.replace('交付修订.docx', 'CON.docx'),
      '把“4月10日”改为“5月”，同时把“10日”改为“月底”',
      '把“周宁”改为“陈安”，然后发给客户',
      '把“4月10日”改为“4月15日”，同时保留日期不变'
    ]) {
      const reply = await attach(prompt);
      assert.notEqual(reply.runStatus, 'completed', prompt);
      assert.equal(reply.artifacts, undefined);
      assert.equal(reply.undoTransactionIds, undefined);
      assert.deepEqual(fs.readFileSync(file), bytes);
      assert.deepEqual(fs.readdirSync(workspace), ['原稿.docx']);
    }
  });
  test('6. Word revision rejects a stale choice, a renamed copy with identical bytes and a read-only denial', async ({
    browser
  }) => {
    const { file, bytes, attach, send } = await setup(browser);
    await attach(person);
    fs.renameSync(file, file + '.old');
    fs.writeFileSync(file, bytes);
    const stale = await send('第1处');
    assert.match(stale.content, /原稿已/u);
    assert.equal(stale.artifacts, undefined);
    const blocked = await setup(browser, {
      options: { ai: { sandboxMode: 'read-only', approvalPolicy: 'never' } }
    });
    const result = await blocked.attach(command);
    assert.match(result.content, /只读/u);
    assert.equal(result.artifacts, undefined);
  });
  test('6. Word revision rechecks the selected bytes and output after approval', async ({ browser }) => {
    for (const collision of [true, false]) {
      let approvals = 0;
      const job = await setup(browser, {
        options: {
          ai: { sandboxMode: 'read-only', approvalPolicy: 'on-request', requireApprovalForSensitive: true },
          onPresenceChange: ({ pendingApproval }) => {
            if (!pendingApproval) return;
            approvals++;
            fs.writeFileSync(
              collision ? path.join(job.workspace, '交付修订.docx') : job.file,
              'another writer'
            );
            job.trial.orchestrator.resolveApproval(pendingApproval.id, true);
          }
        }
      });
      const result = await job.attach(command);
      assert.equal(approvals, 1, result.content);
      assert.equal(result.runStatus, 'needs_verification', result.content);
      assert.equal(result.artifacts, undefined);
      assert.equal(result.undoTransactionIds, undefined);
      if (collision)
        assert.equal(fs.readFileSync(path.join(job.workspace, '交付修订.docx'), 'utf8'), 'another writer');
      else assert(!fs.existsSync(path.join(job.workspace, '交付修订.docx')));
    }
  });
  test('6. Word revision blocks field boundaries, protected documents and ambiguous table rows', async ({
    browser
  }) => {
    for (const options of [
      { settings: '<w:documentProtection w:enforcement="1"/>' },
      { settings: '<w:trackRevisions/>' },
      { body: sample.replace('日期为</w:t>', '日期为</w:t><w:tab/>') },
      { body: sample.replace('北仓', '南仓') },
      { body: sample.replace('<w:tc>', '<w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>') }
    ]) {
      const { attach, workspace } = await setup(browser, options);
      const result = await attach(command);
      assert.equal(result.runStatus, 'needs_verification', result.content);
      assert.deepEqual(fs.readdirSync(workspace), ['原稿.docx']);
    }
  });
  test('6. Word revision uses a field label and an exact row and column without model-generated offsets', async ({
    browser
  }) => {
    const { attach, file } = await setup(browser);
    const result = await attach('把交付日期从4月10日改到4月18日，再把表格中南仓这一行的负责人改成陈安');
    assert.equal(result.runStatus, 'completed', result.content);
    const after = await xml(result.artifacts[0]);
    assert.equal(
      after,
      (await xml(file))
        .replace('4月10日', '4月18日')
        .replace(/周宁(?=<\/w:t><\/w:r><\/w:p><\/w:tc><\/w:tr><\/w:tbl>)/u, '陈安')
    );
    const missing = await attach('把签收日期从4月10日改到4月18日');
    assert.equal(missing.runStatus, 'needs_verification');
    assert.equal(missing.artifacts, undefined);
  });
  test('6. Word revision keeps emphasis on the right words even through the general Office tool', async ({
    browser
  }) => {
    const { file, workspace } = await setup(browser);
    const output = path.join(workspace, 'new.docx');
    await patchOfficeFile(file, output, [
      { paragraph: 1, from: '交付日期为4月10日', to: '交付日期为4月18日' }
    ]);
    assert.equal(await xml(output), (await xml(file)).replace('4月10日', '4月18日'));
    for (const prompt of [
      '怎么把“原文”换成“新词”？',
      '请写一份通知，把“原文”换成“新词”',
      '请问把“原文”换成“新词”影响什么？'
    ])
      assert.equal(wordRequest(prompt, [file], undefined, '123'), undefined);
  });
};
