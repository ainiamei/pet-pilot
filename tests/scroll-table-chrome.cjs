const assert = require('node:assert/strict');

const orders = [
  ['A-26', '36.50'],
  ['A-21', '42'],
  ['A-23', '42'],
  ['A-25', '18.75'],
  ['A-22', '0'],
  ['A-24', '16'],
  ['A-29', '27'],
  ['A-27', '42'],
  ['A-28', '14'],
  ['A-32', '9'],
  ['A-30', '11'],
  ['A-31', '36.50']
];

module.exports = async function checkScrollingTable(tab, command, devtools, context) {
  const { origin, parseTabExport, readTabPage, checkWorkbook } = context;
  const page = (expression) => devtools.eval(tab.session, expression);
  const request = parseTabExport('请把当前表格的订单号和金额滚动导出为订单.xlsx');
  assert.ok(request?.lookup && request.scrollRows, request?.clarification);
  assert.equal(request.filename, '订单.xlsx');

  async function collect(scenario) {
    await page(`window.prepare(${JSON.stringify(scenario)})`);
    const calls = [];
    const requests = [];
    const replies = [];
    const approvals = [];
    const answer = await readTabPage(
      request.lookup,
      origin,
      async (action) => {
        requests.push(action);
        const reply = await command(tab, action);
        replies.push(reply);
        return reply;
      },
      AbortSignal.timeout(35000),
      (call) => void calls.push(call),
      undefined,
      {
        spreadsheet: true,
        scrollRows: true,
        beforeConfirmation: async (_, totalRows) => {
          const top = await page('document.querySelector("#viewport").scrollTop');
          approvals.push({
            totalRows,
            reads: replies.length,
            top,
            starts: await page('window.events.starts')
          });
        }
      }
    );
    const { clicks, starts } = await page('window.events');
    assert.equal(clicks, 0, scenario);
    assert.doesNotMatch(JSON.stringify({ answer, calls }), /readId|followId|advanceId|private-|备注/);
    return { answer, requests, replies, approvals, starts };
  }

  await page("window.prepare('all')");
  const initial = { action: 'snapshot', readOnly: true, scrollRows: true };
  const firstRead = await command(tab, initial);
  const checked = await command(tab, { ...initial, readId: firstRead.readId });
  assert.ok(checked.advanceId);
  assert.equal((await command(tab, { action: 'next_page', advanceId: checked.advanceId })).blocked, true);
  assert.equal((await command(tab, { action: 'scroll_rows', advanceId: checked.advanceId })).blocked, true);
  assert.deepEqual(await page('window.events'), { clicks: 0, starts: [1] });
  console.log('PASS scroll permissions cannot click or survive a mismatched command');

  const { answer, requests, replies, approvals, starts } = await collect('all');
  assert.equal(answer.reason, '');
  assert.deepEqual(approvals, [{ totalRows: 12, reads: 1, top: 0, starts: [1] }]);
  assert.equal(starts[0], 1);
  assert.equal(starts.at(-1), 8);
  assert.equal(requests.length, starts.length * 2);
  const snapshot = { action: 'snapshot', readOnly: true, scrollRows: true };
  for (const [index, start] of starts.entries()) {
    const offset = index * 2;
    const [first, confirmed] = replies.slice(offset, offset + 2);
    if (index) {
      assert.ok(start > starts[index - 1] && start <= starts[index - 1] + 4, 'Ranges must overlap');
      assert.deepEqual(requests[offset], { action: 'scroll_rows', advanceId: replies[offset - 1].advanceId });
    } else {
      assert.deepEqual(requests[offset], snapshot);
    }
    assert.deepEqual(first.range, { start, end: start + 4, total: 12 });
    assert.ok(first.readId);
    assert.equal(first.advanceId, undefined);
    assert.deepEqual(requests[offset + 1], { ...snapshot, readId: first.readId });
    assert.deepEqual(confirmed.range, first.range);
    assert.equal(confirmed.readId, first.readId);
    assert.deepEqual(confirmed.readLines, first.readLines);
    assert.equal(Boolean(confirmed.advanceId), first.range.end < 12);
  }
  const headers = ['订单号', '金额'];
  assert.deepEqual(answer.matrix, [headers, ...orders]);
  assert.deepEqual(
    answer.checks.map(({ passed, pageSource }) => passed && pageSource),
    orders.map(([id, amount]) => ({ origin, text: '订单号：' + id + ' | 金额：' + amount }))
  );
  await checkWorkbook(
    answer,
    '滚动' + request.filename,
    [headers, ...orders.map(([id, amount]) => [id, Number(amount)])],
    context
  );
  console.log('PASS one approval and overlapping scrolls export all 12 verified orders in source order');

  for (const scenario of ['missing', 'gap', 'short', 'replace', 'switch']) {
    const failed = await collect(scenario);
    assert.match(
      failed.answer.reason,
      {
        missing: /总行数/,
        gap: /连续行号/,
        short: /稳定的新记录/,
        replace: /变化/,
        switch: /变化/
      }[scenario],
      scenario
    );
    assert.equal(failed.answer.matrix, undefined, scenario);
    assert.doesNotMatch(failed.answer.content, /A-\d+|\|/, scenario);
    if (scenario === 'missing' || scenario === 'gap') {
      assert.deepEqual(failed.approvals, [], scenario);
      assert.deepEqual(failed.starts, [1], scenario);
    }
    if (scenario === 'replace' || scenario === 'switch') {
      assert.equal(failed.starts.length, 2, scenario);
    }
  }
  console.log('PASS missing totals, row gaps, unreachable rows and changed tables or accounts block export');
};

// Mount only five orders. Padding represents the unmounted rows, so a real
// scroll event is needed to load each new range into the same table.
module.exports.html = `<!doctype html><html lang="zh">
  <title>滚动订单</title>
  <style>
    #viewport { height: 192px; overflow-y: auto; overflow-anchor: none; }
    table { border-spacing: 0; }
    tr { height: 32px; }
  </style>
  <body>
    <main>
      <div aria-label="当前账号" data-account-id="private-north">工作账号</div>
      <div id="viewport">
        <div>
          <table aria-rowcount="13">
            <thead><tr aria-rowindex="1"><th>订单号</th><th>备注</th><th>金额</th></tr></thead>
            <tbody></tbody>
          </table>
        </div>
      </div>
    </main>
    <script>
      const original = document.querySelector('main').cloneNode(true);
      const orders = ${JSON.stringify(orders)};
      document.addEventListener('click', () => window.events.clicks++, true);
      window.prepare = (scenario) => {
        const main = original.cloneNode(true);
        document.querySelector('main').replaceWith(main);
        const viewport = main.querySelector('#viewport');
        let table = main.querySelector('table');
        const events = { clicks: 0, starts: [] };
        window.events = events;
        if (scenario === 'missing') table.removeAttribute('aria-rowcount');
        function render(offset) {
          events.starts.push(offset + 1);
          const total = scenario === 'short' ? 7 : orders.length;
          table.parentElement.style.paddingTop = offset * 32 + 'px';
          table.parentElement.style.paddingBottom = (total - offset - 5) * 32 + 'px';
          const body = table.tBodies[0];
          body.replaceChildren();
          for (let i = offset; i < offset + 5; i++) {
            const [id, amount] = orders[i];
            const row = body.insertRow();
            row.setAttribute('aria-rowindex', i + 2 + (scenario === 'gap' && i >= 3 ? 1 : 0));
            row.insertCell().textContent = id;
            row.insertCell().textContent = 'private-' + id;
            row.insertCell().textContent = amount;
          }
        }
        render(0);
        viewport.addEventListener('scroll', () => {
          setTimeout(() => {
            render(Math.round(viewport.scrollTop / 32));
            if (scenario === 'replace') {
              const copy = table.cloneNode(true);
              table.replaceWith(copy);
              table = copy;
            }
            if (scenario === 'switch') main.querySelector('[data-account-id]').dataset.accountId = 'private-south';
          }, 100);
        });
      };
      window.prepare();
    </script>
  </body></html>`;
