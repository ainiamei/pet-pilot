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
const { repairIntent, repairPlan } = api.exports;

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
