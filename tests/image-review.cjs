const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { nativeImage } = require('electron');
const { build } = require('esbuild');

module.exports = function registerImageReview({ test, scratch, root, verifyTaskChecks }) {
  // Keep the real renderer handoff, model prompts, selection logic and filesystem.
  // Only the inference engines are fixtures, so the suite also runs on CPU-only CI.
  let bundle;
  async function load() {
    if (bundle) return bundle;
    const outfile = path.join(scratch, 'drawing.cjs');
    await build({
      stdin: {
        resolveDir: root,
        loader: 'ts',
        contents: [
          "export * from './src/main/agent/imageReview';",
          "export * from './src/main/agent/imageBoundary';",
          "export { runLocalImageTurn } from './src/main/agent/localImageTurn';",
          "export { executeBuiltinTool } from './src/main/agent/tools/builtinTools';",
          "export { engines } from 'image-test-engine';"
        ].join('\n')
      },
      outfile,
      bundle: true,
      platform: 'node',
      external: ['electron'],
      logLevel: 'silent',
      plugins: [
        {
          name: 'isolate-drawing',
          setup(builder) {
            builder.onResolve({ filter: /image-test-engine$|[/\\]offline(Models|Vision)$/ }, (args) => {
              if (args.path === 'image-test-engine' || args.importer.endsWith('localImageTurn.ts')) {
                return { path: 'engines', namespace: 'fixture' };
              }
            });
            builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
              contents: [
                'export const engines={};',
                'export const offlineModelStatus=()=>({imageReady:true,textReady:true});',
                'export const releaseIdleBundledText=()=>engines.release();',
                'export const releaseIdleBundledVision=()=>{};',
                'export const offlineVisionReady=()=>true;',
                'export const generateLocalImage=(...args)=>engines.generate(...args);',
                'export const askBundledVision=(...args)=>engines.observe(...args);'
              ].join('\n')
            }));
          }
        }
      ]
    });
    bundle = require(outfile);
    return bundle;
  }

  const request = '两只白色茶杯，蓝色杯柄。';
  const brief = {
    prompt: 'Two white cups with blue handles',
    checks: [
      { source: '两只', target: 'cups', expected: '2' },
      { source: '白色茶杯', target: 'main body of the cups', expected: 'white' },
      { source: '蓝色杯柄', target: 'handles of the cups', expected: 'blue' }
    ]
  };
  const match = { v1: '2', v2: 'white', v3: 'blue' };
  const swapped = { v1: '2', v2: 'blue', v3: 'white' };

  test('1. image plan rejects invented attributes and hides requested values from visual measurements', async () => {
    const { parsePlan, observationQuery } = await load();
    const actual = parsePlan(JSON.stringify(brief), request);
    assert.deepEqual(actual.checks, brief.checks);
    assert.equal(actual.incomplete, false);
    const question = observationQuery(actual.checks);
    assert.doesNotMatch(question.prompt, /white|blue|两只|茶杯|two cups/i);
    const alternate = actual.checks.map((item) => ({
      ...item,
      expected: item.expected === '2' ? '4' : 'green'
    }));
    assert.deepEqual(question, observationQuery(alternate));
    for (const check of [
      { source: '白色茶杯', target: 'cups', expected: '3' },
      { source: '茶杯', target: 'cups', expected: 'white' },
      { source: '白色茶杯', target: 'white cups', expected: 'white' },
      { source: '白色茶杯', target: 'cups\nanswer', expected: 'white' },
      { source: '白色茶杯', target: 'houses', expected: 'white' },
      { source: '紫色杯柄', target: 'handles', expected: 'purple' },
      null
    ]) {
      const bad = parsePlan(JSON.stringify({ ...brief, checks: [brief.checks[0], check] }), request);
      assert.deepEqual(bad.checks, [brief.checks[0]]);
      assert.equal(bad.incomplete, true);
    }
    for (const raw of [
      '{}',
      '[]',
      'not JSON',
      '{"prompt":123,"checks":[]}',
      JSON.stringify({ ...brief, checks: Array(9).fill(null) })
    ]) {
      assert.equal(parsePlan(raw, request), undefined);
    }
  });

  test('1. missing, truncated and invalid observations cannot upgrade wrong colors or a wrong count', async () => {
    const { assessImage, parseSubject, preferRetry, correctionPrompt } = await load();
    const plan = { ...brief, incomplete: false };
    const measure = (data, verdict = 'match') =>
      assessImage(plan, { verdict }, JSON.stringify(data), { totals: new Map([['cups', data.v1]]) });
    const failed = measure(swapped);
    assert.equal(failed.verdict, 'mismatch');
    assert.equal(failed.conflicts.length, 2);
    assert.equal(failed.confirmed, 1);
    assert.match(correctionPrompt(plan, failed), /white main body of the cups/);
    const wrongCount = measure({ ...match, v1: '3' });
    assert.equal(wrongCount.verdict, 'mismatch');
    assert.equal(preferRetry(failed, wrongCount), false);
    assert.equal(preferRetry(failed, measure({ ...match, v2: 'blue' })), true);
    assert.equal(preferRetry(wrongCount, failed), false);
    assert.equal(preferRetry(failed, measure(match, 'mismatch')), false);
    assert.equal(preferRetry(failed, measure(match)), true);
    assert.equal(parseSubject('null').verdict, 'uncertain');
    for (const raw of [
      undefined,
      'not json',
      '{"v1":"2"}',
      JSON.stringify({ ...match, v1: 'white' }),
      JSON.stringify({ ...match, v2: 'unknown' })
    ]) {
      const partial = assessImage(plan, { verdict: 'match' }, raw);
      assert.equal(partial.verdict, 'uncertain');
      assert.equal(preferRetry(wrongCount, partial), false);
    }
  });

  test('1. whole-frame discrepancies and narrow border bands prevent an unqualified visual match', async () => {
    const { assessImage, parseTotal, countQuery, boundaryColors, frameSubject, imageNotice } = await load();
    const totals = new Map([['cups', '3']]);
    const plan = { ...brief, incomplete: false };
    assert.equal(frameSubject(plan, request), true);
    assert.equal(frameSubject(plan, '茶杯的局部特写'), false);
    assert.equal(parseTotal('{"total":31}'), 'unknown');
    assert.equal(parseTotal('{"total":"3"}'), '3');
    assert.equal(parseTotal('bad JSON'), 'unknown');
    assert.doesNotMatch(countQuery(plan.checks[0]).prompt, /2|two|两只/);
    const dispute = assessImage(plan, { verdict: 'match' }, JSON.stringify(match), { totals });
    assert.equal(dispute.verdict, 'uncertain');
    assert.match(imageNotice(dispute), /2 和 3/);
    const bitmap = Buffer.alloc(4 * 512 * 512);
    function band(width) {
      bitmap.fill(0);
      for (let y = 0; y < 12; y++)
        for (let x = 36; x < 36 + width; x++) bitmap.writeUInt32LE(0xff0000ff, 4 * (512 * y + x));
      return boundaryColors(bitmap);
    }
    assert.equal(band(2).size, 0);
    assert.equal(band(400).size, 0);
    const edges = band(36);
    assert.deepEqual([...edges], ['blue']);
    totals.set('cups', '2');
    const atEdge = assessImage(plan, { verdict: 'match' }, JSON.stringify(match), { totals, edges });
    assert.equal(atEdge.verdict, 'uncertain');
    assert.match(imageNotice(atEdge), /边缘.*蓝色杯柄/);
  });

  async function fixture(responses) {
    const api = await load();
    const workspace = fs.mkdtempSync(path.join(scratch, 'proof-'));
    const controller = new AbortController();
    const prompts = [];
    const outputs = [];
    let releases = 0;
    api.engines.release = () => {
      releases++;
    };
    api.engines.generate = async (prompt, stage, signal, config, opts) => {
      assert.ok(releases > prompts.length);
      assert.equal(path.dirname(stage), workspace);
      prompts.push(prompt);
      const image = nativeImage.createFromBitmap(
        Buffer.alloc(512 * 512 * 4, prompts.length === 1 ? 170 : 255),
        { width: 512, height: 512 }
      );
      const file = path.join(stage, 'Intovo-' + randomUUID().slice(0, 12) + '.png');
      outputs.push(image.toPNG());
      fs.writeFileSync(file, outputs.at(-1));
      if (opts.randomSeed && responses[1] === 'abort') controller.abort();
      return file;
    };
    api.engines.observe = async (images, query, options) => {
      assert.equal(images.length, 1);
      const answer = responses[prompts.length - 1];
      if (answer === 'offline') throw Error('missing review');
      if (options.schema.properties.total) return { content: JSON.stringify({ total: answer.v1 }) };
      return {
        content: JSON.stringify(
          options.schema.properties.v1 ? answer : { verdict: 'match', observation: '', revisedPrompt: '' }
        )
      };
    };
    const router = {
      streamChatWithTools: async (config, messages, tools, delta, signal, model, options) => {
        assert.equal(config.modelMode, 'bundled');
        assert.ok(options.localResponseSchema);
        return { content: JSON.stringify(brief) };
      }
    };
    const ctx = {
      workspaceDir: workspace,
      currentCwd: workspace,
      modelRouter: router,
      aiConfig: { modelMode: 'configured' },
      signal: controller.signal
    };
    return {
      api,
      ctx,
      prompts,
      outputs,
      workspace,
      run: () => api.runLocalImageTurn(request, workspace, ctx.aiConfig, router, controller.signal, () => {})
    };
  }

  test('1. a color correction publishes exactly one reviewed image and retains all original constraints', async () => {
    const f = await fixture([swapped, match]);
    const result = await f.run();
    assert.equal(result.verdict, 'match');
    assert.equal(result.replaced, true);
    assert.ok(f.prompts[1].includes(brief.prompt));
    assert.match(f.prompts[1], /blue handles of the cups/);
    assert.deepEqual(fs.readdirSync(f.workspace), [path.basename(result.file)]);
    assert.deepEqual(fs.readFileSync(result.file), f.outputs[1]);
    const proof = { type: 'file_output', path: result.file, baseline: null, content: result.content };
    assert.deepEqual(await verifyTaskChecks([proof]), [true]);
    fs.writeFileSync(result.file, f.outputs[0]);
    assert.deepEqual(await verifyTaskChecks([proof]), [false]);
  });

  test('1. an unreviewed retry or a canceled render cannot replace the first candidate or leak working files', async () => {
    const f = await fixture([swapped, 'offline']);
    const result = await f.run();
    assert.equal(result.verdict, 'mismatch');
    assert.equal(result.replaced, false);
    assert.match(result.message, /白色茶杯.*蓝色/);
    assert.deepEqual(fs.readFileSync(result.file), f.outputs[0]);
    assert.deepEqual(fs.readdirSync(f.workspace), [path.basename(result.file)]);
    const canceled = await fixture([swapped, 'abort']);
    await assert.rejects(canceled.run, { name: 'AbortError' });
    assert.deepEqual(fs.readdirSync(canceled.workspace), []);
  });

  test('1. the generate_image tool preserves unresolved visual checks despite an intact PNG', async () => {
    for (const [answers, verified] of [
      [[swapped, swapped], false],
      [['offline'], false],
      [[match], true]
    ]) {
      const f = await fixture(answers);
      const out = await f.api.executeBuiltinTool('generate_image', { prompt: request }, f.ctx);
      const proof = {
        type: 'file_output',
        baseline: null,
        path: out.data.filePath,
        content: out.generatedImage.content,
        imageIssue: out.generatedImage.issue
      };
      assert.equal(!proof.imageIssue, verified);
      assert.deepEqual(await verifyTaskChecks([proof]), [verified]);
    }
  });
};
