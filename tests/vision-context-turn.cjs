const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const imageUrl = 'data:image/png;base64,' + pixel;
const description = '两张图中的编号分别为 R72 和 B14。';
const prompt = '请比较截图与 @file:说明.md 的内容。';
const reference = '文档标识 C390';
const answer = '文档和截图中的编号不同。';
const usage = { promptTokens: 15, completionTokens: 4, totalTokens: 19 };

module.exports = function register({ test, scratch, orchestrate }) {
  function setup(browser, rounds, bundled = true) {
    const workspace = fs.mkdtempSync(path.join(scratch, 'vision-context-'));
    const images = ['一.png', '二.PNG'].map((name) => path.join(workspace, name));
    for (const image of images) fs.writeFileSync(image, Buffer.from(pixel, 'base64'));
    fs.writeFileSync(path.join(workspace, '说明.md'), reference);
    const run = orchestrate(browser, rounds, { workspace, ai: { mainModel: 'mock-vision' } });
    const { orchestrator, session } = run;
    const reports = [];
    orchestrator.modelRouter.usesBundledText = () => bundled;
    orchestrator.modelRouter.analyzeUserImages = async (_config, urls, question) => {
      reports.push({ urls, question });
      return { content: description, usage };
    };
    return {
      ...run,
      images,
      reports,
      send: (attachments = images) =>
        orchestrator.sendMessage({ sessionId: session.id, mode: 'safe_code', prompt, attachments })
    };
  }

  test('18. local tool turns keep quoted text and transcriptions across a retry and never upload historical images', async ({
    browser
  }) => {
    const calls = [];
    const capture = (messages) => {
      calls.push(structuredClone(messages));
      return answer;
    };
    const run = setup(browser, [
      (messages) => {
        capture(messages);
        throw Object.assign(new Error('interrupted'), { streamInterrupted: true });
      },
      capture,
      capture
    ]);
    const session = await run.send();
    const [question, reply] = session.messages.slice(-2);
    assert.equal(reply.content, answer);
    assert.equal(question.attachmentDescription, description);
    assert.equal(reply.usage.totalTokens, usage.totalTokens);
    assert.deepEqual(run.reports, [{ urls: [imageUrl, imageUrl], question: prompt }]);
    assert.equal(calls.length, 2);
    for (const messages of calls) {
      const input = messages.find((item) => item.role === 'user' && item.content.includes(prompt));
      assert.ok(input.content.includes(description));
      assert.ok(input.content.includes(reference));
      assert.ok(!JSON.stringify(messages).includes('image_url'));
    }
    run.orchestrator.modelRouter.usesBundledText = () => false;
    let reads = 0;
    run.orchestrator.readImageAttachmentAsDataUrl = () => {
      reads++;
      return imageUrl;
    };
    await run.run('safe_code', '复述刚才的相同点。');
    assert.equal(reads, 0);
    assert.equal(calls.length, 3);
    const next = JSON.stringify(calls[2]);
    assert.ok(next.includes(description));
    assert.ok(!next.includes('image_url') && !next.includes(reference) && !next.includes('一.png'));
    assert.equal(run.reports.length, 1);
  });

  test('18. a provider rejecting image input after reconnect retries with the original image bytes and quote', async ({
    browser
  }) => {
    const calls = [];
    const run = setup(
      browser,
      [
        (messages) => {
          calls.push(structuredClone(messages));
          fs.unlinkSync(run.images[0]);
          throw Object.assign(new Error('interrupted'), { transportFailure: true });
        },
        (messages) => {
          calls.push(structuredClone(messages));
          throw Object.assign(new Error('unsupported media'), { status: 415 });
        },
        (messages) => {
          calls.push(structuredClone(messages));
          return answer;
        }
      ],
      false
    );
    const session = await run.send();
    assert.equal(session.messages.at(-1).content, answer);
    assert.deepEqual(run.reports, [{ urls: [imageUrl, imageUrl], question: prompt }]);
    assert.equal(calls.length, 3);
    for (const request of calls.slice(0, 2)) {
      const input = request.find((item) => item.role === 'user' && Array.isArray(item.content));
      assert.deepEqual(
        input.content.filter((part) => part.type === 'image_url').map((part) => part.image_url.url),
        [imageUrl, imageUrl]
      );
      assert.ok(JSON.stringify(input.content).includes(reference));
    }
    const retry = JSON.stringify(calls[2]);
    assert.ok(retry.includes(description) && retry.includes(reference));
    assert.ok(!retry.includes('image_url'));
  });

  test('18. chat and tool turns read the captured screenshot before answering from a verified file', async ({
    browser
  }) => {
    for (const mode of ['chat', 'safe_code', 'auto']) {
      const workspace = fs.mkdtempSync(path.join(scratch, 'mixed-'));
      const file = path.join(workspace, 'screen.png');
      fs.writeFileSync(file, Buffer.from(pixel, 'base64'));
      fs.writeFileSync(path.join(workspace, '清单.md'), '批次编号为 0745。');
      let reads = 0;
      const run = orchestrate(
        browser,
        [
          (messages, tools) => {
            const data = messages.at(-1).content;
            assert.match(data, /CODE 5036/);
            assert.match(data, /批次编号为 0745/);
            assert.equal(tools.length, 0);
            return '5036,0745';
          }
        ],
        {
          workspace,
          ai: { modelMode: 'bundled' },
          dependencies: {
            osDriver: {
              recognizeImageText: async () => {
                reads++;
                return 'CODE 5036';
              }
            }
          }
        }
      );
      const session = await run.orchestrator.sendMessage({
        mode,
        sessionId: run.session.id,
        prompt: '请提取图片和 @file:清单.md 中的编号，用逗号分隔。',
        attachments: [file]
      });
      const [user, reply] = session.messages.slice(-2);
      assert.equal(reads, 1, reply.content);
      assert.equal(reply.content, '5036,0745');
      assert.equal(user.attachmentDescription, 'CODE 5036');
      assert.equal(reply.runStatus, 'answered');
    }
  });
  test('18. changed screenshot bytes during local OCR stop a mixed turn before inference', async ({
    browser
  }) => {
    const workspace = fs.mkdtempSync(path.join(scratch, 'ocr-edit-'));
    const file = path.join(workspace, 'screen.png');
    fs.writeFileSync(file, Buffer.from(pixel, 'base64'));
    fs.writeFileSync(path.join(workspace, '清单.md'), '批次编号为 0745。');
    const run = orchestrate(browser, [], {
      workspace,
      ai: { modelMode: 'bundled' },
      dependencies: {
        osDriver: {
          recognizeImageText: async () => {
            fs.appendFileSync(file, 'changed');
            return 'CODE 5036';
          }
        }
      }
    });
    const session = await run.orchestrator.sendMessage({
      mode: 'chat',
      sessionId: run.session.id,
      prompt: '请提取图片和 @file:清单.md 中的编号，用逗号分隔。',
      attachments: [file]
    });
    assert.equal(session.messages.at(-1).runStatus, 'failed');
    assert.match(session.messages.at(-1).content, /图像附件已变化/);
    assert.equal(session.messages.at(-2).attachmentDescription, undefined);
  });
  test('18. missing, empty or excessive images and empty transcriptions cannot produce an ungrounded answer', async ({
    browser
  }) => {
    for (const scenario of ['missing', 'empty', 'over-limit', 'blank-report']) {
      let requests = 0;
      const run = setup(browser, [
        () => {
          requests++;
          return answer;
        }
      ]);
      if (scenario === 'missing') fs.unlinkSync(run.images[1]);
      if (scenario === 'empty') fs.truncateSync(run.images[1]);
      if (scenario === 'over-limit') run.images.push(...run.images, run.images[0]);
      if (scenario === 'blank-report')
        run.orchestrator.modelRouter.analyzeUserImages = async () => ({ content: ' ', usage });
      const reply = (await run.send()).messages.at(-1);
      assert.equal(reply.runStatus, 'failed', scenario + ' ' + reply.content);
      assert.match(reply.content, /图像|图片/);
      assert.equal(requests, 0);
      assert.equal(run.reports.length, 0);
    }
  });
};
