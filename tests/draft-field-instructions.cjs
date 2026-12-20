const assert = require('node:assert/strict');

module.exports = function registerDraftFieldInstructions({ test, draftFieldInstruction: read }) {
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
};
