const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/shared/repairIntent.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const api = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(api, require);
const { additionalChecks, additionalCommands, afterRepair, ambiguousAddition, repairIntent, repairPlan } =
  api.exports;

function expectKind(prompts, kind) {
  for (const prompt of prompts) {
    assert.equal(repairIntent(prompt), kind, String(prompt));
    if (kind) assert.deepEqual(repairPlan(prompt), [kind], prompt);
  }
}

function expectPlan(prompts, checks) {
  for (const prompt of prompts) {
    assert.deepEqual(repairPlan(prompt), checks, String(prompt));
    assert.equal(repairIntent(prompt), undefined, String(prompt));
  }
}

test('explicit project failures identify one check before any run is available', () => {
  expectKind(
    [
      '测试失败了，帮我修好',
      '修复失败的测试',
      '修复失败的单测',
      '请帮我把当前项目中失败的单元测试修好。',
      '修复仓库里没通过的测试用例',
      '单元测试未通过，麻烦帮我修复一下',
      '请修复测试报错',
      '修复当前项目中所有失败的测试',
      '修复单元测试中的错误',
      'fix failing tests',
      'Please fix all the failing unit tests in this repository!',
      'Fix the test failures in this project.',
      'Tests are failing. Please fix them.',
      'The test suite failed, fix it.',
      'Ｆｉｘ　ｆａｉｌｉｎｇ　ｔｅｓｔｓ！'
    ],
    'test'
  );
  expectKind(
    ['lint 报错了，帮我解决一下', '修复静态检查错误', 'Fix the lint errors.', 'Lint failed, please fix it.'],
    'lint'
  );
  expectKind(
    [
      '修复项目构建失败的问题',
      '构建没通过，帮我修一下',
      'Fix the failing build.',
      'Please resolve the build error.'
    ],
    'build'
  );
  expectKind(
    [
      '解决类型检查报错',
      '类型校验失败了，请修好。',
      'Fix typecheck errors',
      'resolve the type-check failures'
    ],
    'typecheck'
  );
});

test('an explicit run and repair or a repeat of the same check retains its kind', () => {
  expectKind(
    [
      '请运行测试并修复报错',
      '运行项目测试，修复所有失败用例',
      '先跑一遍单测，然后帮我修复所有失败项',
      '请把失败的测试修好，并重新验证',
      '修复失败的测试并重跑测试',
      '测试失败了，帮我修好并再跑一次',
      'Run the tests and fix any failures.',
      'Run all the unit tests, then fix any errors and rerun them.',
      'fix the failing tests and rerun them',
      'fix failing tests and run them again',
      '修复失败测试并验证',
      'Please fix the failing tests, then rerun the tests'
    ],
    'test'
  );
  expectKind(['运行 lint 并修复错误', 'Run lint and fix all errors.'], 'lint');
  expectKind(['请执行构建并修复错误', 'Run the build and resolve any errors.'], 'build');
  expectKind(
    ['执行类型检查，修复所有报错，再跑一遍类型检查', 'Run type checking, fix the errors.'],
    'typecheck'
  );
});

test('information requests, examples and negated, conditional or vague instructions are not repairs', () => {
  expectPlan([
    '',
    '  ',
    null,
    undefined,
    [],
    10,
    '帮我修好',
    '测试失败了',
    '重跑失败的测试',
    '修复测试',
    '测试通过了，帮我修复',
    '请解释如何修复失败的测试',
    '解释“修复失败的测试”',
    '如果测试失败了，帮我修好',
    '修复失败的测试？',
    '测试为什么失败了，怎么修好？',
    '请运行测试并解释报错',
    '请不要修复失败的测试',
    '不要运行测试，只说怎么修复失败的测试',
    '仅给建议，修复失败的测试',
    '修复失败的测试，但不要运行命令',
    'fix tests',
    'fix it',
    'tests failed',
    'please run tests',
    'run the failing tests',
    'can you fix the failing tests?',
    'Why did the tests fail?',
    'Explain how to fix failing tests',
    'if tests fail, please fix them',
    "don't fix failing tests",
    'Fix failing tests without running them',
    'Please fix failing tests?',
    '"fix failing tests"',
    'Fix failing tests\n',
    ' '.repeat(241) + 'fix failing tests'
  ]);
});

test('repair plans retain both the reported failure and the requested verification', () => {
  expectPlan(
    [
      '修好测试并确保构建通过',
      '测试失败了，帮我修好，并确保构建通过',
      '修复失败的测试并验证构建',
      '修复失败的测试并重跑构建',
      '修复测试和构建错误',
      '测试和构建都失败了，帮我修好',
      '请修复失败的测试和构建。',
      'Fix the failing tests and make sure the build passes.',
      'Fix the test failures and verify the build.',
      'Run the unit tests and the build, then fix any failures.'
    ],
    ['test', 'build']
  );
  expectPlan(
    ['运行测试和类型检查并修复报错', 'Run tests and type checking and fix any errors.'],
    ['test', 'typecheck']
  );
  expectPlan(['Fix the failing tests and rerun lint'], ['test', 'lint']);
  expectPlan(['fix build and lint failures'], ['build', 'lint']);
});

test('ordered check lists preserve the first mention of each family exactly once', () => {
  expectPlan(
    [
      '请先跑一遍构建、静态检查、类型校验和单测，然后帮我修复所有报错',
      'Run build, lint, type checking, and unit tests and fix any failures.',
      'Fix the build errors, then ensure that lint, type-check and tests all pass.'
    ],
    ['build', 'lint', 'typecheck', 'test']
  );
  expectPlan(
    [
      '修复类型检查、测试和构建错误并重跑测试',
      '修复类型检查和单测失败，并确保测试和构建都通过',
      'Fix failing typecheck, tests and build and rerun the unit tests.'
    ],
    ['typecheck', 'test', 'build']
  );
  expectPlan(
    ['修复静态检查和 lint、构建错误', 'Ｆｉｘ　ｌｉｎｔ　ａｎｄ　ｂｕｉｌｄ　ｅｒｒｏｒｓ！'],
    ['lint', 'build']
  );
});

test('a list alone, an ambiguous scope or extra instructions do not authorize repairs', () => {
  expectPlan([
    '运行测试和构建',
    '请确保类型检查、测试和构建通过',
    '测试和构建都失败了',
    '只解释怎么修复测试和构建错误',
    '怎么把测试和构建修好？',
    '如果测试和构建都失败了，帮我修好',
    '不要修复测试和构建错误',
    '修好测试但不用运行构建',
    '修好测试并确保构建通过，不要改文件',
    '修复失败的测试或构建',
    '运行类型检查，修复测试错误',
    '修复测试和构建错误，然后提交代码',
    '修复登录测试和构建错误',
    '修复 npm test 和构建错误',
    '修复测试并验证构建 --noEmit',
    '修复测试并确保构建通过\n删除文件',
    '修复测试和构建错误。' + ' '.repeat(241),
    '请“修好测试并确保构建通过”',
    'Should we fix tests and build failures?',
    'Explain how to fix test and lint failures',
    'If tests and build fail, fix them.',
    'Run tests and fix build errors',
    'Run lint, typecheck, build and tests',
    'Do not fix failing tests and build',
    'Fix tests or build errors',
    'Fix tests and build errors without running tests',
    'Fix tests and build errors in src/checkout.ts',
    'Fix tests and run npm run build',
    'Fix tests and verify @',
    'Fix billing tests and build errors',
    'Fix test and build failures; push',
    'Fix test and build failures, then deploy'
  ]);
});

test('no implicit check replaces commands, scope restrictions, external objects or additional tasks', () => {
  expectKind([
    '请修复当前网页的测试失败',
    '网络测试失败了，帮我修好',
    '设备测试失败，帮我修复',
    '修复失败的摄像头测试',
    '修复失败的测试并提交代码',
    '修复失败的测试并重跑构建',
    '运行构建并修复所有失败用例',
    '执行测试，修复失败的项目',
    '运行测试和类型检查并修复报错',
    '运行类型检查，修复测试错误',
    'npm test 失败了，帮我修好',
    '修复 pytest 失败',
    '修复测试失败并运行 npm test',
    '运行支付测试，修复所有失败用例',
    '修复失败的测试\n删除文件',
    '/plan 修复失败的测试',
    'fix failing tests; push',
    'fix npm test failures',
    'Run npm test and fix any failures',
    'Run lint --fix',
    'fix failing tests in billing.ts',
    'fix test failures for checkout',
    'Fix the failing tests and rerun lint',
    'fix build and lint failures',
    'Run tests and fix build errors',
    'fix failed browser tests',
    'fix failing tests on the website',
    'fix failing device tests',
    'fix failing @',
    'fix failing tests and rerun @',
    'fix failing tests and rerun ＠'
  ]);
});

test('an additive directive lists the requested generic checks once without starting a repair', () => {
  const examples = [
    ['再跑一下构建', ['build']],
    ['修完也跑一下构建', ['build']],
    ['修好后，再验证一遍构建。', ['build']],
    ['请帮我把构建也跑一下', ['build']],
    ['也要确保构建通过', ['build']],
    ['构建也要通过', ['build']],
    ['别忘了跑构建', ['build']],
    ['加一个构建检查', ['build']],
    ['再加上类型检查和 lint', ['typecheck', 'lint']],
    ['修完再跑测试和构建', ['test', 'build']],
    ['还要运行单元测试', ['test']],
    ['顺便跑下代码静态检查', ['lint']],
    ['另外，再跑一下构建', ['build']],
    ['修完帮我跑一下构建', ['build']],
    ['请在修复完成后再执行构建', ['build']],
    ['顺便也跑一下类型检查', ['typecheck']],
    ['再跑一下静态检查，完成后告诉我结果', ['lint']],
    ['再跑一下静态检查并告诉我结果。', ['lint']],
    ['修完后，再验证构建和静态检查，然后汇报运行结果。', ['build', 'lint']],
    ['Also run the build and lint and tell me the results.', ['build', 'lint']],
    ['再加一个类型检查', ['typecheck']],
    ['再跑一下静态检查和 lint', ['lint']],
    ['请一并运行类型校验、构建、单测和 lint', ['typecheck', 'build', 'test', 'lint']],
    ['再跑测试、构建和单元测试', ['test', 'build']],
    ['also run the build and lint', ['build', 'lint']],
    ['Please run typecheck too.', ['typecheck']],
    ['Please also make sure the tests and build both pass.', ['test', 'build']],
    ['Don’t forget to run unit tests!', ['test']],
    ['After the fix, run lint and the build.', ['lint', 'build']],
    ['Run type checking as well.', ['typecheck']],
    ['Add a build check.', ['build']],
    ['Ａｌｓｏ　ｒｕｎ　ＬＩＮＴ！', ['lint']]
  ];
  for (const [prompt, expected] of examples) {
    assert.deepEqual(additionalChecks(prompt), expected, prompt);
    assert.equal(additionalCommands(prompt), undefined, prompt);
    assert.equal(ambiguousAddition(prompt), false, prompt);
    assert.equal(repairPlan(prompt), undefined, prompt);
  }
});

test('literal package commands retain the exact runner and script independently of generic names', () => {
  for (const [prompt, command, kind] of [
    ['再跑一下 npm run build', 'npm run build', 'build'],
    ['再加上 `npm run lint`', 'npm run lint', 'lint'],
    ['also run pnpm test', 'pnpm test', 'test'],
    ['Please also run yarn test.', 'yarn test', 'test'],
    ['修复后也运行 npm test', 'npm test', 'test'],
    ['修好再跑一下 npm run build，完成后告诉我结果。', 'npm run build', 'build'],
    ['After the fix, run pnpm test, then report the results.', 'pnpm test', 'test'],
    ['Run bun run typecheck too.', 'bun run typecheck', 'typecheck']
  ]) {
    assert.deepEqual(additionalCommands(prompt), [{ kind, command }], prompt);
    assert.equal(additionalChecks(prompt), undefined, prompt);
    assert.equal(ambiguousAddition(prompt), false, prompt);
    assert.equal(repairPlan(prompt), undefined, prompt);
  }
  for (const runner of ['npm', 'yarn', 'pnpm', 'bun']) {
    for (const kind of ['test', 'build', 'lint', 'typecheck']) {
      const command = runner + ' run ' + kind;
      assert.deepEqual(additionalCommands('再跑 ' + command), [{ kind, command }]);
    }
  }
});

test('questions, replacements, restrictions and unrelated follow-ups cannot add checks', () => {
  for (const prompt of [
    '',
    undefined,
    null,
    [],
    7,
    ' '.repeat(241) + '再跑构建',
    '构建',
    '运行构建',
    '构建失败了',
    '取消测试，改跑构建',
    '改为构建',
    '只跑构建',
    '别再跑构建',
    '不用再加上类型检查和 lint',
    '再跑测试或构建',
    '要不要再跑一下构建',
    '再跑一下构建？',
    '再跑一下构建吗',
    '怎么再跑构建',
    '如果修完了，再跑一下构建',
    '也跑构建，但不要修改代码',
    '先别写文件，再跑一下构建',
    '别忘了跑构建并部署',
    '修完再跑构建，提交代码',
    '「再跑构建」',
    '请解释“再跑构建”',
    '再加上测试用例',
    '顺便跑一下构建脚本',
    '再跑支付测试',
    '再跑一下测试 ./src/one.ts',
    '再跑一下 @',
    '再跑一下 ＠',
    '再跑一下测试\n',
    '再跑一下构建\u2028提交代码',
    '还要运行 npm test 和构建',
    '只运行 npm test',
    '再跑 npm run lint，不修改源码',
    '修完再跑 npm run build？',
    'run build',
    'add tests',
    'also add tests',
    'run only lint',
    'run lint instead',
    'also run typecheck?',
    'if needed, also run lint',
    'please explain how to also run tests',
    'also run all billing tests',
    'also run lint and commit',
    'also run the build without editing',
    'also run the build or lint',
    'also run tests in src/app.ts',
    'also run lint --fix',
    'also run npm run lint and npm test',
    'also run npm run build instead'
  ]) {
    assert.equal(additionalChecks(prompt), undefined, String(prompt));
    assert.equal(additionalCommands(prompt), undefined, String(prompt));
    assert.equal(afterRepair(prompt), false, String(prompt));
  }
});

test('scripts must be single, literal and unmodified by normalization', () => {
  for (const command of [
    'npm build',
    'npm t',
    'npm.cmd test',
    'npm run-script lint',
    'bun test',
    'npm run test:unit',
    'npm run build:prod',
    'npm run lint --fix',
    'npm run typecheck -- --noEmit',
    'npm run deploy',
    'node --test',
    'npx tsc --noEmit',
    'go test ./...',
    'pytest',
    'cargo test',
    'npm run build > out',
    'npm test && npm run build',
    'npm run build; git status',
    'npm test | cat',
    'npm test ./file.ts',
    'npm RUN build',
    'npm run Build',
    'NPM test',
    'ｎｐｍ run build',
    'npm run ｂｕｉｌｄ',
    'npm  run build',
    'npm run\tbuild',
    'npm　test',
    'npm run test\u200b',
    'npm run build\n',
    'pnpm run lint -q'
  ]) {
    for (const prompt of ['再跑一下 ' + command, 'also run ' + command]) {
      assert.equal(additionalCommands(prompt), undefined, prompt);
      assert.equal(additionalChecks(prompt), undefined, prompt);
    }
    assert.equal(afterRepair('修完再跑一下 ' + command), false, command);
    assert.equal(afterRepair('After the fix, run ' + command), false, command);
  }
  for (const prompt of ['npm run build', '再跑一下 \x60npm run lint', 'npm test too', '“再跑 npm test”'])
    assert.equal(additionalCommands(prompt), undefined, prompt);
});

test('only explicit post-repair timing on an accepted addition delays a check', () => {
  for (const prompt of [
    '修完之后再跑一下构建',
    '请帮我改完再加上类型检查和 lint',
    '修好也要确保构建通过',
    '请在修复完成后再执行构建',
    '修复后也运行 npm test',
    '修好再跑一下 npm run build，完成后告诉我结果。',
    '修改完成以后，再加上 \x60npm run lint\x60',
    'After the fix, run lint and the build.',
    'Please after the repair also run pnpm test.',
    'After the changes, run \x60bun run typecheck\x60.'
  ])
    assert.equal(afterRepair(prompt), true, prompt);
  for (const prompt of [
    '再跑一下构建',
    '再加上 npm run lint',
    '别忘了跑测试',
    'Please also run pnpm test.',
    'Run typecheck too.',
    '修完之后',
    '修好之后只跑构建',
    '修完后不要跑测试',
    '改完再跑构建和 npm run lint',
    '修完后先解释怎么运行构建',
    '修好测试并确保构建通过',
    'After the fix, can you run lint?',
    'After the fix, run lint then commit.',
    'After the repair run npm run lint --fix.'
  ])
    assert.equal(afterRepair(prompt), false, prompt);
});

test('a clear request plus an unsupported condition cannot silently become a broader command', () => {
  for (const prompt of [
    '顺便再跑一下 lint，别动其它文件',
    '再跑一下静态检查，完成后告诉我结果并提交代码',
    '再跑一下构建，并只改源码',
    '修完再跑测试和构建，提交代码',
    '也跑构建，但不要修改代码',
    '另外，再跑一下构建然后部署',
    '还要运行 npm test 和构建',
    '再跑 npm run lint --fix',
    '再跑一下 npm run test -- --filter=checkout',
    '再跑测试 ./app.test.ts',
    'also run tests components/cart.test.ts',
    '修完再跑测试\n然后提交',
    '再跑 npm run lint --if-present',
    'also run npm test -- --grep @slow',
    '再加上 \x60npm run test:unit\x60',
    '修完再跑一下 npm run ｂｕｉｌｄ',
    '别忘了跑构建并部署',
    'also run lint and commit',
    'also run lint --fix',
    'After the fix, run yarn run lint --fix',
    'run lint too, but do not edit files',
    'run \x60npm run lint\x60 too, but do not edit files',
    'also run the build without editing',
    'also run tests in src/checkout.test.ts',
    'also run npm run lint and npm test'
  ]) {
    assert.equal(additionalChecks(prompt), undefined, prompt);
    assert.equal(additionalCommands(prompt), undefined, prompt);
    assert.equal(afterRepair(prompt), false, prompt);
    assert.equal(ambiguousAddition(prompt), true, prompt);
  }
});

test('unrelated work, questions and withdrawals do not block the current task', () => {
  for (const prompt of [
    null,
    undefined,
    9,
    '只改源码',
    '只跑构建',
    '改为运行测试',
    '不要再跑测试',
    '再跑构建，改为只跑测试',
    '再跑测试还是算了',
    '取消测试，改跑构建',
    '再跑测试，先取消这条',
    '再跑构建之前先停止',
    '再跑测试，别再跑构建',
    '再跑测试，会不会失败',
    '再跑一下构建，需要多久',
    '再跑一下 lint 会怎样',
    '再跑 npm run lint --fix 有副作用吗',
    '顺便再跑一下 lint，别动其它文件？',
    '例如再跑构建，提交代码',
    '如果修完再跑构建，应该怎么做',
    '再跑测试，举个例子',
    '请解释“再跑一下构建并部署”',
    '再跑一下摄像头测试，别动源码',
    'please run lint --fix',
    'run lint instead',
    'also run lint instead of the tests',
    'Do not also run build',
    'also run npm run build --quiet?',
    'What if I also run tests and lint?',
    'also run tests, cancel that',
    'for example, also run build with --verbose',
    'after the fix, could you please run tests'
  ])
    assert.equal(ambiguousAddition(prompt), false, String(prompt));
});
