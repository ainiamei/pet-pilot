const { poll } = require('./packaged-workbench.cjs');

// Exercise the native drag gesture and copy availability without replacing the user's clipboard.
async function verifyChatCopy(workbench, prompt, reply) {
  async function drag(selector, text) {
    const points = await poll(
      () =>
        workbench.evaluate(`(() => {
        const line = Array.from(document.querySelectorAll('${selector}'))
          .find((element) => element.textContent === ${JSON.stringify(text)});
        if (line?.firstChild?.nodeType !== Node.TEXT_NODE) return null;
        const range = document.createRange();
        range.setStart(line.firstChild, 0);
        range.setEnd(line.firstChild, 7);
        const rect = range.getBoundingClientRect();
        return rect.width ? { left: rect.left + 1, right: rect.right - 1, y: (rect.top + rect.bottom) / 2 } : null;
      })()`),
      8000,
      'copy_text_missing'
    );
    const mouse = (type, x, buttons) =>
      workbench.input('dispatchMouseEvent', {
        type,
        x,
        y: points.y,
        button: 'left',
        buttons,
        clickCount: 1
      });
    await mouse('mousePressed', points.left, 1);
    await mouse('mouseMoved', points.right, 1);
    await mouse('mouseReleased', points.right, 0);
    return poll(
      () =>
        workbench.evaluate(`String(window.getSelection()) === ${JSON.stringify(text.slice(0, 7))} &&
        document.queryCommandEnabled('copy') && !!document.querySelector('button[aria-label="复制选中内容"]:enabled')`),
      3000,
      'copy_selection_missing'
    );
  }

  return {
    promptTextSelected: await drag('.msg-user > div', prompt),
    replyTextSelected: await drag('.md-content p', reply),
    copyActionsAvailable: await workbench.evaluate(`['复制提问', '复制回复'].every(label =>
      !!document.querySelector('button[aria-label="' + label + '"]:enabled'))`)
  };
}

module.exports = { verifyChatCopy };
