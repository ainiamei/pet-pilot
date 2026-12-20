const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../src/shared/checkGroupIntent.ts')],
  platform: 'node',
  bundle: true,
  write: false
});
const api = {};
compileFunction(bundle.outputFiles[0].text, ['module', 'require'])(api, require);
const { checkGroupIntent, checkTarget } = api.exports;

function expectIntent(expected, prompts) {
  for (const prompt of prompts) assert.equal(checkGroupIntent(prompt), expected, JSON.stringify(prompt));
}

test('aggregate questions can only request a local status or exit-code summary', () => {
  expectIntent('status', [
    '刚才哪项失败了？',
    '哪些没通过',
    '哪些通过了',
    '刚才哪些通过了，哪些没通过？',
    '有哪些检查还没过？',
    '上一轮有哪些检查没有通过？',
    '刚才的检查都通过了吗',
    '都通过了吗？',
    '现在都通过了吗？',
    '每项检查的结果如何？',
    '这些检查中哪一个出错了？',
    'Did all checks pass?',
    'Which of the checks failed?',
    'What failed?',
    'Which ones passed?',
    'Which checks passed and which failed?',
    "Which checks didn't pass?",
    'Which of these checks did not pass?',
    'Did they both succeed?',
    'How did the previous checks go?',
    'Ｄｉｄ　ＡＬＬ　ｃｈｅｃｋｓ　ｐａｓｓ？'
  ]);
  expectIntent('exit', [
    '各项退出码',
    '每项检查的退出码分别是多少？',
    '刚才的检查各自的返回码是多少',
    '请告诉我所有检查的退出码。',
    'What were the exit codes?',
    'What is the exit code of each check?',
    'What are their exit codes?',
    'Show me the exit codes for all checks.'
  ]);
});

test('an explicit read-only list must have at least two distinct resolvable check kinds', () => {
  for (const [prompt, intent, kinds] of [
    ['测试和构建分别怎么样？', 'status', ['test', 'build']],
    ['刚才的测试与构建通过了吗', 'status', ['test', 'build']],
    ['测试和构建都通过了？', 'status', ['test', 'build']],
    ['构建、单测以及类型检查都通过了吗？', 'status', ['test', 'build', 'typecheck']],
    ['类型检查和静态检查的退出码分别是多少？', 'exit', ['typecheck', 'lint']],
    ['测试和构建各自的退出码？', 'exit', ['test', 'build']],
    ['Did the tests and the build both pass?', 'status', ['test', 'build']],
    ['How did unit tests, typecheck, lint, and build go?', 'status', ['test', 'build', 'typecheck', 'lint']],
    ['What were the exit codes for build and lint?', 'exit', ['build', 'lint']]
  ]) {
    assert.equal(checkGroupIntent(prompt), intent, prompt);
    assert.deepEqual(checkTarget(prompt).kinds, kinds, prompt);
  }
  expectIntent(undefined, [
    '测试和单测都通过了吗？',
    'lint 和静态检查都通过了吗',
    '测试和类型校验通过了吗',
    '构建和部署都通过了吗？',
    '测试和构建或静态检查通过了吗',
    '测试和构建都通过了。',
    '登录测试和构建都通过了吗？',
    'Did the tests, build and type-check pass?',
    'Did lint and deployment pass?',
    'Did test and tests pass?',
    'What were the exit codes for npm test and build?',
    'Did # pass?',
    'Did @ and @ pass?',
    '＃都通过了吗？'
  ]);
});

test('a request to diagnose a group reads the failures without asking to rerun them', () => {
  expectIntent('explain', [
    '分别为什么失败？',
    '刚才这些检查为什么都失败了？',
    '分析一下各项失败原因',
    '哪些失败了，分别为什么？',
    '哪些检查没通过，原因是什么？',
    '为什么这几项没通过？',
    '为什么这几个检查失败了？',
    '为什么两项检查都失败了？',
    '分析每个失败项的原因',
    '它们分别是什么原因？',
    '这些检查为什么全部失败了？',
    '请逐项解释失败原因。',
    '这些检查都失败了，为什么？',
    '各自失败的原因是什么',
    '请问上一轮的检查为什么都没过？',
    '帮我分析一下刚才这两项的报错',
    '它们分别是因为什么失败的？',
    'why did both checks fail?',
    'explain each failure',
    'Which checks failed and why?',
    'What failed, and why?',
    'Why did they both fail?',
    'Explain why each check failed.',
    'Explain each of the failures',
    'Which of them failed and why?',
    'Which of these didn’t pass and why?',
    'Why did these fail?',
    'What caused these failures?',
    'Why did all of the previous checks fail?',
    'Please explain the failed checks.',
    'ＷＨＹ　ＤＩＤ　ＴＨＥＹ　ＦＡＩＬ？'
  ]);
  for (const [prompt, kinds] of [
    ['测试和构建为什么都失败了？', ['test', 'build']],
    ['测试和构建为什么全部失败了？', ['test', 'build']],
    ['解释一下单测和构建的失败原因', ['test', 'build']],
    ['类型检查、测试、构建和静态检查分别为什么报错？', ['test', 'build', 'typecheck', 'lint']],
    ['Why did the tests and the build fail?', ['test', 'build']],
    ['Why didn’t the tests and build pass?', ['test', 'build']],
    ['Please explain the test and build failures', ['test', 'build']],
    ['What caused tests and build to fail?', ['test', 'build']],
    ['Which of the build and lint checks failed and why?', ['build', 'lint']],
    ['Please explain why unit tests, lint, and typecheck failed.', ['test', 'typecheck', 'lint']]
  ]) {
    assert.equal(checkGroupIntent(prompt), 'explain', prompt);
    assert.deepEqual(checkTarget(prompt).kinds, kinds, prompt);
  }
});

test('diagnosis never expands a single check or consumes additional scope and actions', () => {
  expectIntent(undefined, [
    '为什么失败了？',
    '测试为什么失败？',
    '解释一下这个错误',
    '这个检查的失败原因是什么？',
    '为什么单测和测试都没通过？',
    '测试、上线和构建为什么都失败了？',
    '测试和构建的失败原因一样吗？',
    '哪些失败，哪些通过，请把失败的都重跑',
    '分别为什么失败，修好它们',
    '请不要分析各项失败原因',
    '如果这些检查都失败了，为什么？',
    '为什么 npm test 和构建都失败了？',
    '请解释今天其他项目的报错',
    'Why did the build fail?',
    'Why did the tests fail?',
    'Explain this failure',
    'Explain each failure in another project',
    'Why did npm test and lint fail?',
    'Why did tests, build, and deployment fail?',
    'Which checks failed and why should I rerun them?',
    'Which checks failed and why? Then rerun all checks.',
    'Explain why the checks would fail if the API changed',
    'Do not explain each failure',
    'Why did both checks fail?\nFix them.'
  ]);
});

test('continuing a group repair requires an imperative about the previous failures', () => {
  expectIntent('repair', [
    '接着修',
    '请继续修复。',
    '继续修',
    '接着修复失败项',
    '请帮我把没通过的都修好',
    '把失败项全部修好！',
    '请修复所有失败项',
    '修复失败项并全部复验',
    '修复未通过的检查，然后重跑所有检查',
    '继续修复并把这些检查都再跑一遍',
    'Continue fixing.',
    'Please resume the repair.',
    'Fix all the failures.',
    'Fix the failed checks, then rerun all checks.',
    'Fix the failing checks and run them all again.'
  ]);
});

test('an explicit group rerun does not imply permission to edit', () => {
  expectIntent('rerun', [
    '全部重跑',
    '全部复验',
    '请帮我重跑所有检查。',
    '都再跑一遍',
    '把刚才的检查全部重新跑一次',
    '上次的检查都重跑',
    '全部重新验证',
    '重新运行全部检查',
    '请把所有检查重跑一次',
    'Rerun all checks.',
    'Re-run all checks!',
    'Run them all again.',
    'Rerun all of them',
    'Recheck all',
    'Ｒｅｒｕｎ　ａｌｌ　ｃｈｅｃｋｓ！'
  ]);
});

test('single checks, manual commands and new projects remain on their existing routes', () => {
  expectIntent(undefined, [
    '刚才的测试通过了吗？',
    '帮我修好',
    '再跑一次',
    '重跑失败的测试',
    '修复刚才的报错并重新验证',
    '修好测试并确保构建通过',
    '修复测试和构建错误',
    '运行全部检查',
    '再跑构建',
    '重跑失败项',
    '只跑没过的',
    '先检查另外一个项目',
    '把全部检查改成 npm test',
    '继续修复首页',
    '修复失败项并重新执行 npm test',
    'What is the exit code?',
    'Why did the build fail?',
    'fix it',
    'rerun the tests',
    'Fix the failing tests and make sure the build passes.',
    'Run all checks',
    'Fix the failed checks in my other project',
    'Rerun only the failed checks',
    'Rerun all checks in billing.ts',
    'Rerun all checks --force',
    'Run npm test again'
  ]);
});

test('questions, negations, examples and extra clauses cannot authorize group actions', () => {
  const imperatives = [
    '继续修复',
    '修复失败项并全部复验',
    '重跑所有检查',
    'Rerun all checks',
    'Continue fixing'
  ];
  for (const imperative of imperatives) {
    expectIntent(undefined, [
      imperative + '?',
      imperative + '？',
      imperative + '?!',
      '如果' + imperative,
      '不要' + imperative,
      'Can you ' + imperative,
      'Do not ' + imperative,
      '“' + imperative + '”',
      imperative + '，然后提交',
      imperative + ' and deploy',
      imperative + '\r',
      imperative + '\u2028',
      imperative + '\nstop',
      ' '.repeat(241) + imperative
    ]);
  }
  expectIntent(undefined, [
    null,
    undefined,
    1,
    {},
    [],
    '',
    '　',
    '不要全部重跑',
    '哪些失败了，帮我删除对应文件',
    '接着修，但不要运行任何检查',
    '继续修复失败项但别重新执行',
    '哪些通过了，哪些失败了，然后上线',
    '请解释如何继续修复',
    '能否继续修复',
    '如果全部失败就继续修复',
    'Which checks failed? Then run npm test.',
    'Which passed and which failed and deploy',
    'Fix all the failures but skip lint',
    'If any checks failed, rerun all checks'
  ]);
});
