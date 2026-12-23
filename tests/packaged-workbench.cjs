const { execFile, spawn } = require('node:child_process');
const { mkdir, realpath, stat, writeFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { setTimeout: wait } = require('node:timers/promises');

const exec = promisify(execFile);

async function poll(check, timeoutMs, code) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(code);
    await wait(300);
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', ({ data }) => {
    const reply = JSON.parse(data);
    const request = pending.get(reply.id);
    if (!request) return;
    pending.delete(reply.id);
    clearTimeout(request.timer);
    request.resolve(reply);
  });
  socket.addEventListener('close', () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error('workbench_disconnected'));
    }
    pending.clear();
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('workbench_connection_timeout')), 10_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('workbench_connection_failed')); }, { once: true });
    });
  } catch (error) {
    socket.close();
    throw error;
  }

  async function command(method, params, timeoutMs = 18_000) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('workbench_disconnected');
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('workbench_call_timeout'));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  return {
    close: () => socket.close(),
    async input(method, params) {
      const result = await command('Input.' + method, params);
      if (result.error) throw new Error('workbench_input_error');
    },
    async evaluate(expression, timeoutMs) {
      const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
      if (result.error?.message === 'Execution context was destroyed.') throw new Error('workbench_context_reloaded');
      if (/\bENOSPC\b/.test(result.result?.exceptionDetails?.exception?.description ?? '')) {
        throw new Error('acceptance_disk_full');
      }
      if (result.error || result.result?.exceptionDetails) throw new Error('workbench_api_error');
      return result.result?.result?.value;
    }
  };
}

async function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return;
  if (process.platform === 'win32') {
    await exec('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 8_000, windowsHide: true }).catch(() => {});
  } else {
    const descendants = await exec('/bin/ps', ['-axo', 'pid=,ppid='], { timeout: 3000 }).then(({ stdout }) => {
      const pairs = stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
      const owned = new Set([child.pid]);
      for (let before = 0; before !== owned.size;) {
        before = owned.size;
        for (const [pid, parent] of pairs) if (owned.has(parent)) owned.add(pid);
      }
      return [...owned].slice(1).reverse();
    }).catch(() => []);
    for (const pid of descendants) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
    }
  }
  child.kill('SIGTERM');
  await poll(() => child.exitCode !== null || child.signalCode, 4500, 'app_cleanup_timeout').catch(() => child.kill('SIGKILL'));
}

async function launchWorkbench(location, scratch, { preserveProfile = false } = {}) {
  const isMac = process.platform === 'darwin';
  if (!isMac && process.platform !== 'win32') throw new Error('requires_macos_or_windows');
  const target = await realpath(location);
  const executable = isMac ? path.join(target, 'Contents', 'MacOS', path.basename(target, '.app'))
    : target.toLowerCase().endsWith('.exe') ? target : path.join(target, 'Intovo.exe');
  const resources = isMac ? path.join(target, 'Contents', 'Resources') : path.join(path.dirname(executable), 'resources');
  if (!(await stat(path.join(resources, 'app.asar'))).isFile()) throw new Error('requires_packaged_app');
  const profile = path.join(scratch, 'profile');
  const data = path.join(profile, 'petpilot-data');
  const workspace = path.join(scratch, 'workspace');
  await Promise.all([mkdir(data, { recursive: true }), mkdir(workspace, { recursive: true })]);
  await writeFile(path.join(data, '.migrated-from-pet-pilot'), '');
  if (!preserveProfile) {
    await writeFile(path.join(data, 'settings.json'), JSON.stringify({
      workspaceDir: workspace,
      ai: { modelMode: 'bundled', provider: 'openai', apiKey: '', baseUrl: 'http://127.0.0.1:1/v1', requireApprovalForSensitive: true }
    }), { mode: 0o600 });
  }

  const lease = createServer();
  await new Promise((resolve, reject) => {
    lease.once('error', reject);
    lease.listen(0, '127.0.0.1', resolve);
  });
  const port = lease.address().port;
  await new Promise((resolve) => lease.close(resolve));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['PETPILOT_ACCEPT_API_KEY', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS'].includes(key.toUpperCase())
  ));
  const child = spawn(executable, [
    '--user-data-dir=' + profile, '--remote-debugging-port=' + port, '--remote-debugging-address=127.0.0.1',
    '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1]', '--enable-logging=stderr',
    // The isolated acceptance profile only stores fixture credentials.
    ...(isMac ? ['--use-mock-keychain'] : [])
  ], { stdio: 'ignore', env, cwd: path.dirname(executable), windowsHide: process.platform === 'win32' });
  let launchError = false;
  child.on('error', () => { launchError = true; });

  let devtools;
  try {
    const entry = await poll(async () => {
      if (launchError || child.exitCode !== null || child.signalCode) throw new Error('packaged_app_exited');
      const views = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
        .then((result) => result.json()).catch(() => []);
      return views.find((view) => view.type === 'page' && view.url.startsWith('file:') && view.url.includes('/workbench/'));
    }, 120_000, 'packaged_workbench_not_found');
    const url = new URL(entry.webSocketDebuggerUrl);
    if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || Number(url.port) !== port) {
      throw new Error('invalid_workbench_debugger');
    }
    devtools = await connect(url);
    await poll(() => devtools.evaluate('Boolean(window.pilotAPI)').catch((error) => {
      if (error.message !== 'workbench_context_reloaded') throw error;
    }), 20_000, 'packaged_preload_not_found');

    const call = (method, ...args) => devtools.evaluate(`window.pilotAPI[${JSON.stringify(method)}](...${JSON.stringify(args)})`,
      method === 'kbAddPath' || method === 'kbSearch' ? 60_000 : undefined);

    async function awaitTurn(sessionId, { timeoutMs = 150_000, after, executionId } = {}) {
      const session = JSON.stringify(sessionId);
      const previous = JSON.stringify(after);
      return poll(async () => {
        const result = await devtools.evaluate(`(async () => {
          const session = (await window.pilotAPI.getInitState()).sessions.find((item) => item.id === ${session});
          const reply = session?.messages.at(-1);
          if (${JSON.stringify(executionId)} && reply?.executionId !== ${JSON.stringify(executionId)}) return null;
          if (reply?.role !== 'assistant' || !reply.runStatus || reply.runStatus === 'running' || reply.id === ${previous}) return null;
          return { workspace: session.workspaceDir, replyId: reply.id, status: reply.runStatus,
            bundled: reply.bundledInference === true, assisted: reply.assistedExecution === true,
            content: reply.content, artifacts: reply.artifacts ?? [], checkpoint: Boolean(session.checkpoint),
            calls: (reply.toolCalls ?? []).map(({ name, status, args, result }) => ({ name, status, action: args?.action, result })) };
        })()`);
        return result && { ...result, sessionId };
      }, timeoutMs, 'task_timeout');
    }

    return {
      resources, workspace, call, awaitTurn, evaluate: devtools.evaluate, input: devtools.input,
      async evaluatePet(expression) {
        const views = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
          .then((result) => result.json());
        const view = views.find((entry) => entry.type === 'page' && entry.url.startsWith('file:') && entry.url.includes('/pet/'));
        if (!view) return;
        const connection = await connect(new URL(view.webSocketDebuggerUrl));
        try { return await connection.evaluate(expression); }
        finally { connection.close(); }
      },
      pendingApproval: () => devtools.evaluate('window.pilotAPI.getInitState().then(({presence}) => presence?.pendingApproval)'),
      async sessionContains(id, expected) {
        return devtools.evaluate(`window.pilotAPI.getInitState().then(({sessions}) => sessions.some((session) =>
          session.id === ${JSON.stringify(id)} && session.messages.some((message) => message.content.includes(${JSON.stringify(expected)}))))`);
      },
      modelStatus: () => devtools.evaluate('window.pilotAPI.offlineModelStatus().then(({textReady, imageReady, visionReady}) => ({textReady, imageReady, visionReady}))'),
      async visionFixture(shape = false) {
        const image = await devtools.evaluate(`(() => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 512;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = 'white';
          ctx.fillRect(0, 0, 512, 512);
          if (${shape}) {
            ctx.fillStyle = '#ec1a11';
            ctx.fillRect(95, 160, 322, 192);
            return canvas.toDataURL('image/png').split(',')[1];
          }
          ctx.fillStyle = 'black';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.font = 'bold 76px sans-serif';
          ctx.fillText('CODE 7249', 256, 256);
          return canvas.toDataURL('image/png').split(',')[1];
        })()`);
        if (!image) throw new Error('vision_fixture_not_rendered');
        const file = path.join(workspace, shape ? 'fixture-shape.png' : 'fixture-screen.png');
        await writeFile(file, Buffer.from(image, 'base64'));
        return file;
      },
      settings: (ai) => devtools.evaluate(`window.pilotAPI.updateSettings({ai:${JSON.stringify(ai)}}).then(() => true)`),
      async send(prompt, mode = 'auto', timeoutMs, attachments) {
        const result = await call('sendAgentPrompt', { prompt, mode, attachments });
        if (result?.ok !== true) {
          if (typeof result?.error === 'string' && result.error.includes('激活')) throw new Error('activation_required');
          throw new Error('task_not_queued');
        }
        if (typeof result.sessionId !== 'string' || !result.sessionId.trim() ||
            typeof result.executionId !== 'string' || !result.executionId.trim()) throw new Error('missing_task_receipt');
        return awaitTurn(result.sessionId, { timeoutMs, executionId: result.executionId });
      },
      async close() {
        devtools.close();
        await killTree(child);
      }
    };
  } catch (error) {
    devtools?.close();
    await killTree(child);
    throw error;
  }
}

module.exports = { launchWorkbench, poll };
