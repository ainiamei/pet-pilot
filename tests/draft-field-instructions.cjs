const assert = require('node:assert/strict');

module.exports = function registerDraftFieldInstructions({
  test,
  draftFieldInstruction: read,
  handoffFieldInstruction: handoff
}) {
  test('11. named fields retain the exact requested values before the submission step', async () => {
    const request =
      '请将原网页的项目名称填为北区，把「项目编号」改成「PX-22」，在“内部备注”填写成待复核并提交表单。';
    assert.deepEqual(read(request, '项目名称'), { expected: '北区' });
    assert.deepEqual(read(request, '项目编号'), { expected: 'PX-22' });
    assert.deepEqual(read(request, '内部备注'), { expected: '待复核' });
    assert.equal(read(request, '名称'), undefined);
    assert.deepEqual(read('请把税率(%)填成 5.25 并提交。', '税率(%)'), { expected: '5.25' });
    assert.deepEqual(read('频率选每周，编号填 PX-22。', '频率'), { expected: '每周' });
  });

  test('11. punctuation or instructions inside a quoted value never bind another control', async () => {
    const note = '  客户，项目名称填错误；不要修改「负责人」。并提交  ';
    const request = '只填草稿。内部备注填入“' + note + '”，把负责人设为陈宁。';
    assert.deepEqual(read(request, '内部备注'), { expected: note });
    assert.equal(read(request, '项目名称'), undefined);
    assert.deepEqual(read(request, '负责人'), { expected: '陈宁' });
    assert.deepEqual(read('备注填写「待核对并提交」。', '备注'), { expected: '待核对并提交' });
    assert.equal(read('说明「把备注填成新内容」的含义。', '备注'), undefined);
    assert.equal(read('备注填写“客户，项目名称填错误。', '项目名称'), undefined);
    assert.equal(read('备注填写「第一行\n项目名称填错误\n末行」。', '项目名称'), undefined);
  });

  test('11. an explicit preservation request wins even after an earlier assignment', async () => {
    for (const instruction of [
      '保留「归属部门」',
      '保留归属部门原样',
      '请务必保留归属部门原值',
      '请不要修改归属部门',
      '归属部门不变',
      '归属部门保持不变',
      '别改“归属部门”'
    ]) {
      const request = '归属部门填写北区，' + instruction + '。';
      assert.deepEqual(read(request, '归属部门'), { preserve: true }, instruction);
      assert.equal(read(request, '部门'), undefined);
    }
    assert.deepEqual(read('请将项目名称填为北区并保留归属部门原样。', '归属部门'), { preserve: true });
    assert.deepEqual(read('请将项目名称填为北区并保留归属部门原样。', '项目名称'), { expected: '北区' });
  });

  test('11. field mentions, hypothetical values and questions do not prescribe an edit', async () => {
    for (const request of [
      '请查看备注。',
      '备注填为待复核吗？',
      '如果备注填写北区，结果会怎样？',
      '例如，备注填北区。',
      '备注填入。'
    ]) {
      assert.equal(read(request, '备注'), undefined, request);
    }
  });

  test('11. English field assignments keep quoted instructions and decimal punctuation literal', async () => {
    const request =
      'Please fill "Notes" with "Hold, set Amount to 99.00", keep Region unchanged. Set Amount to 10.75 and submit.';
    assert.deepEqual(read(request, 'Notes'), { expected: 'Hold, set Amount to 99.00' });
    assert.deepEqual(read(request, 'Amount'), { expected: '10.75' });
    assert.deepEqual(read(request, 'Region'), { preserve: true });
    assert.deepEqual(read("Don't change the Department.", 'Department'), { preserve: true });
  });

  test('11. handoff distinguishes desired checkbox states from preserving the current state', async () => {
    for (const [request, checked] of [
      ['请勾选邮件通知。', true],
      ['把「邮件通知」勾选上并提交。', true],
      ['开启邮件通知。', true],
      ['请把邮件通知打开。', true],
      ['请在“邮件通知”复选框打勾。', true],
      ['关闭邮件通知。', false],
      ['请将邮件通知关闭。', false],
      ['请取消勾选“邮件通知”复选框。', false],
      ['请取消勾选邮件通知。', false],
      ['不要勾选“邮件通知”。', false],
      ['不要再勾选邮件通知。', false],
      ['不再勾选邮件通知。', false],
      ['邮件通知取消勾选，然后提交表单。', false]
    ]) {
      assert.deepEqual(handoff(request, '邮件通知'), { checked }, request);
      assert.equal(handoff(request, '通知'), undefined, request);
      assert.equal(read(request, '邮件通知'), undefined, request);
    }
    assert.deepEqual(handoff('勾选邮件通知，保持邮件通知不变。', '邮件通知'), { preserve: true });
    assert.deepEqual(handoff('请不要修改邮件通知。', '邮件通知'), { preserve: true });
    assert.deepEqual(handoff('勾选邮件通知，关闭邮件通知。', '邮件通知'), { preserve: true });
  });

  test('11. handoff uses the exact dropdown label alongside checkbox and text instructions', async () => {
    const request = '项目名称填为「北区」，请将区域选为华东并勾选邮件通知，再取消勾选短信提醒并提交。';
    assert.deepEqual(handoff(request, '项目名称'), { expected: '北区' });
    assert.deepEqual(handoff(request, '区域'), { expected: '华东' });
    assert.deepEqual(handoff(request, '邮件通知'), { checked: true });
    assert.deepEqual(handoff(request, '短信提醒'), { checked: false });
    assert.deepEqual(handoff('区域选择华东。', '区域'), { expected: '华东' });
    assert.deepEqual(handoff('区域选「华东，华南」并提交。', '区域'), { expected: '华东，华南' });
    assert.deepEqual(handoff('将区域选择为华东。', '区域'), { expected: '华东' });
    assert.deepEqual(handoff('把区域切换到华东。', '区域'), { expected: '华东' });
    assert.deepEqual(handoff('在区域下拉框中选中「华东」。', '区域'), { expected: '华东' });
    assert.deepEqual(handoff('区域不要更改。', '区域'), { preserve: true });
  });

  test('11. checkbox commands inside quoted values or questions do not authorize changes', async () => {
    for (const request of [
      '如果勾选邮件通知，会怎样？',
      '例如，勾选邮件通知。',
      '勾选邮件通知？',
      '是否勾选邮件通知。',
      '检查邮件通知是否已勾选。',
      '打开邮件通知吗？',
      '请不要再开启邮件通知。',
      '不需要再打开邮件通知。',
      '备注填为「请关闭邮件通知」。',
      '备注填为「示例，勾选邮件通知」。',
      '备注填写“客户，勾选邮件通知。',
      '备注填写「客户\n勾选邮件通知\n明天确认」。',
      '「请勾选邮件通知」。'
    ])
      assert.equal(handoff(request, '邮件通知'), undefined, request);
    assert.deepEqual(handoff('区域选「华东并勾选邮件通知」。', '区域'), { expected: '华东并勾选邮件通知' });
    assert.deepEqual(handoff('勾选确认(可选)。', '确认(可选)'), { checked: true });
  });

  test('11. English handoff instructions keep option labels and checked states separate', async () => {
    const request = 'Select "East" for Region and check "Email alerts", then uncheck SMS and submit.';
    assert.deepEqual(handoff(request, 'Region'), { expected: 'East' });
    assert.deepEqual(handoff(request, 'Email alerts'), { checked: true });
    assert.deepEqual(handoff(request, 'SMS'), { checked: false });
    assert.deepEqual(handoff("Don't check Email alerts.", 'Email alerts'), { checked: false });
    assert.deepEqual(handoff('Please tick the "Email alerts" checkbox.', 'Email alerts'), { checked: true });
    assert.deepEqual(handoff('Leave Email alerts unchecked.', 'Email alerts'), { checked: false });
    assert.deepEqual(handoff('Check Email alerts, keep Email alerts unchanged.', 'Email alerts'), {
      preserve: true
    });
    assert.equal(handoff('Fill Notes with "Check Email alerts and submit".', 'Email alerts'), undefined);
    assert.equal(handoff('Check if Email alerts is selected.', 'Email alerts'), undefined);
  });
};
