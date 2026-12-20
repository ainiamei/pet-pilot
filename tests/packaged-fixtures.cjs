const { createServer } = require('node:http');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { randomBytes } = require('node:crypto');

const receipt = 'Fixture submission confirmed R-304';
const fieldValue = 'PetPilot release fixture';
const browserCode = 'BROWSER-K17';
const note = 'PetPilot packaged delivery receipt R-304\n';
const label = 'Submit fixture';

function sse(response, options) {
  const delta = options.calls ? {
    tool_calls: options.calls.map(([name, args], index) => ({
      index,
      id: 'fixture-' + randomBytes(6).toString('hex'),
      type: 'function',
      function: { name, arguments: JSON.stringify(args) }
    }))
  } : { content: options.text };
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  response.end('data: ' + JSON.stringify({
    choices: [{ index: 0, delta, finish_reason: null }]
  }) + '\n\ndata: ' + JSON.stringify({
    choices: [{ index: 0, delta: {}, finish_reason: options.calls ? 'tool_calls' : 'stop' }]
  }) + '\n\ndata: [DONE]\n\n');
}

async function bodyOf(request, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new Error('fixture_request_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function serveFixtures(live) {
  const token = 'test-only-' + randomBytes(12).toString('hex');
  let apiRequests = 0;
  let apiFailures = 0;
  let liveRequests = 0;
  let advertisedWrites = 0;
  let hiddenWriteProbes = 0;
  let recipe;
  let cursor = 0;
  const submissions = [];
  const servedRoutes = new Map();
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/browser-read') {
        servedRoutes.set(url.pathname, (servedRoutes.get(url.pathname) ?? 0) + 1);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><html lang="en"><title>Read-only fixture</title>
          <h1>Read-only fixture</h1><p>Verification code: <strong>${browserCode}</strong></p></html>`);
        return;
      }
      if (request.method === 'GET' && url.pathname === '/login-report') {
        servedRoutes.set(url.pathname, (servedRoutes.get(url.pathname) ?? 0) + 1);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><title>Sign in</title><h1>Sign in to view report</h1><form><label>Password<input type="password"></label></form>');
        return;
      }
      if (request.method === 'GET' && url.pathname === '/operator-session') {
        response.writeHead(303, { Location: '/private-report', 'Set-Cookie': 'fixture-auth=yes; HttpOnly; SameSite=Lax; Path=/' }).end();
        return;
      }
      if (request.method === 'GET' && url.pathname === '/private-report') {
        if (!request.headers.cookie?.includes('fixture-auth=yes')) {
          response.writeHead(303, { Location: '/login-report' }).end();
          return;
        }
        servedRoutes.set(url.pathname, (servedRoutes.get(url.pathname) ?? 0) + 1);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><title>Operations report</title><h1>Operations report</h1><p>Verified total: 163.50 CNY</p>');
        return;
      }
      if (request.method === 'GET' && url.pathname === '/form') {
        servedRoutes.set(url.pathname, (servedRoutes.get(url.pathname) ?? 0) + 1);
        response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        response.end(`<!doctype html><html lang="en"><title>Packaged acceptance form</title>
          <h1>Packaged acceptance form</h1><form method="post" action="/submit">
          <label>Fixture name <input required name="name"></label>
          <button type="submit">${label}</button></form>
          <p id="result">Waiting for fixture submission</p>
          <script>document.querySelector('form').onsubmit = async (event) => {
            event.preventDefault();
            const data = new URLSearchParams(new FormData(event.target));
            const result = await fetch('/submit', { method: 'POST', body: data });
            document.querySelector('#result').textContent = await result.text();
          };</script></html>`);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/submit') {
        const input = new URLSearchParams(await bodyOf(request, 4096)).get('name');
        submissions.push(input);
        response.writeHead(input === fieldValue ? 200 : 422, { 'Content-Type': 'text/plain' });
        response.end(input === fieldValue ? receipt : 'Wrong fixture field value');
        return;
      }
      if (request.method === 'POST' && ['/api/v1/chat/completions', '/live/v1/chat/completions'].includes(url.pathname)) {
        if (request.headers.authorization !== 'Bearer ' + token) {
          apiFailures++;
          response.writeHead(401).end();
          return;
        }
        const raw = await bodyOf(request, 2 * 1024 * 1024);
        if (url.pathname.startsWith('/live/')) {
          if (!live) {
            response.writeHead(404).end();
            return;
          }
          liveRequests++;
          const result = await fetch(live.endpoint, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(60_000),
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + live.key },
            body: raw
          });
          if (!result.ok || !result.body) {
            await result.body?.cancel();
            response.writeHead(result.status || 502, { 'Content-Type': 'application/json' });
            response.end(JSON.stringify({ error: { code: 'upstream_fixture_failed' } }));
            return;
          }
          response.writeHead(result.status, { 'Content-Type': result.headers.get('Content-Type') ?? 'text/event-stream' });
          await pipeline(Readable.fromWeb(result.body), response);
          return;
        }
        apiRequests++;
        const body = JSON.parse(raw);
        const step = recipe?.[cursor++];
        const available = new Set(body.tools?.map((tool) => tool.function?.name));
        if (step === 'quota') {
          response.writeHead(429, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'insufficient_quota' } }));
          return;
        }
        if (available.has('write_file')) advertisedWrites++;
        // A model can return an unadvertised call. Permit exactly this one negative test,
        // while retaining normal tool validation for every other fixture response.
        const probe = step?.probeHiddenWrite === true;
        const invalidCalls = probe
          ? step.calls?.length !== 1 || step.calls[0][0] !== 'write_file'
          : step?.calls?.some(([name]) => !available.has(name));
        if (!body.stream || !Array.isArray(body.messages) || !step || invalidCalls) {
          apiFailures++;
          response.writeHead(400).end();
          return;
        }
        if (probe && !available.has('write_file')) hiddenWriteProbes++;
        await step.inspectMessages?.(body.messages);
        // Steering may have cancelled this inference while the fixture held its response.
        if (!response.destroyed) sse(response, step);
        return;
      }
      response.writeHead(404).end();
    } catch {
      apiFailures++;
      if (!response.headersSent) response.writeHead(502);
      response.end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin, token, receipt, fieldValue, note, label, browserCode, submissions, servedRoutes,
    counts: () => ({ apiRequests, apiFailures, liveRequests }),
    writeProbes: () => ({ advertisedWrites, hiddenWriteProbes }),
    script: (steps) => { recipe = steps; cursor = 0; },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })
  };
}

module.exports = { serveFixtures };
