const endpoint = 'http://127.0.0.1:43782';
const processId = crypto.randomUUID();
let focusEpoch = 0;
let pumping = false;
let timer;

async function post(route, token, data) {
  const response = await fetch(endpoint + route, { method: 'POST', signal: AbortSignal.timeout(4500),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  if (response.status === 401) return { revoked: true };
  if (!response.ok) throw new Error('授权已失效或本机应用不可用。');
  return response.json();
}

const key = (tab) => 'tab:' + tab;
const target = (grant) => ({ tab: grant.tab, sessionId: grant.sessionId });
const reject = (text) => ({ text, blocked: true, notExecuted: true });

// Only this bundled function is injected into Chrome's extension world.
function operate(command, origin, epoch) {
  const refused = (text) => ({ blocked: true, notExecuted: true, text });
  if (location.origin !== origin) return refused('页面已离开授权站点。');
  const state = (globalThis.petPilotHandoff ??= { refs: new Map(), accounts: [] });
  const trim = (text) => (text || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  const label = (node) => trim(node.getAttribute('aria-label') || [...(node.labels || [])].map((item) => item.innerText).join(' ') ||
    node.innerText || node.getAttribute('title') || node.getAttribute('placeholder') || node.getAttribute('name'));
  const visible = (node) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return node.isConnected && box.width > 0 && box.height > 0 && style.visibility === 'visible' && style.display !== 'none';
  };
  const isLogin = [...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code]')].some(visible);
  if (isLogin) {
    state.refs.clear();
    return { ...refused('请在授权的原标签页完成登录或验证，然后从检查点继续。'), login: true };
  }
  // Keep exact nodes and full comparison values in Chrome's isolated extension world.
  // The accessible name often stays fixed while the selected account changes.
  const accounts = [];
  const keys = ['data-account', 'data-account-id', 'data-recipient', 'data-recipient-id'];
  const candidates = document.querySelectorAll(
    'select, button, input, textarea, [role="button"], [data-account], [data-account-id], ' +
      '[data-recipient], [data-recipient-id], [aria-label], [aria-labelledby]'
  );
  for (const item of candidates) {
    if (item.matches('input[type="password"], input[type="hidden"], input[type="file"]')) continue;
    const name = label(item);
    const labelledBy = (item.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent)
      .join(' ')
      .trim();
    const metadata = [name, labelledBy, item.id, item.name, item.autocomplete].join(' ');
    if (
      !keys.some((key) => item.hasAttribute(key)) &&
      !/account|账号|账户|用户名|username|profile|recipient|收件人|接收人/i.test(metadata)
    )
      continue;
    if (/password|one-time|密码|验证码|信用卡|\bcc-/i.test(metadata) || !visible(item)) continue;
    const selected =
      item instanceof HTMLSelectElement
        ? [...item.selectedOptions].map((option) => [option.value, option.label])
        : undefined;
    const text = selected ? selected.map(([, title]) => title).join(', ') : item.innerText;
    const value = typeof item.value === 'string' ? item.value : '';
    const showValue = selected || item instanceof HTMLInputElement || item instanceof HTMLTextAreaElement;
    const detail = [...new Set([name || trim(labelledBy), trim(text), showValue ? trim(value) : ''])]
      .filter(Boolean)
      .join(' ');
    const identity = JSON.stringify([
      name,
      labelledBy,
      text,
      value,
      selected,
      item.checked,
      item.getAttribute('aria-valuetext'),
      item.getAttribute('aria-checked'),
      item.getAttribute('aria-selected'),
      ...keys.map((key) => item.getAttribute(key))
    ]);
    accounts.push({ node: item, identity, detail });
  }
  if (command.action === 'snapshot') {
    state.refs.clear();
    state.accounts = accounts;
    state.url = location.href;
    const controls = [...document.querySelectorAll('a[href],button,input,textarea,select,[role=button]')]
      .filter((node) => visible(node) && node.type !== 'hidden' && node.type !== 'password')
      .slice(0, 120);
    const lines = controls.map((node, index) => {
      const ref = 't' + (index + 1);
      state.refs.set(ref, { node, label: label(node), epoch });
      return '@' + ref + ' ' + node.tagName.toLowerCase() + ' ' + label(node);
    });
    return {
      text: [document.title, location.origin, ...lines, document.body?.innerText?.slice(0, 4200) || ''].join(
        '\n'
      )
    };
  }
  if (
    state.url !== location.href ||
    state.accounts.length !== accounts.length ||
    accounts.some(
      ({ node, identity }, index) =>
        node !== state.accounts[index].node || identity !== state.accounts[index].identity
    )
  ) {
    state.refs.clear();
    return refused('账号、收件人或页面已变化。请重新读取网页。');
  }
  const observed = state.refs.get(command.ref || '');
  const node = observed?.node;
  if (
    !node ||
    !visible(node) ||
    node.disabled ||
    node.closest('[inert],[aria-disabled=true]') ||
    observed.epoch !== epoch ||
    observed.label !== label(node)
  ) {
    return refused('目标控件已变化。请重新读取网页。');
  }
  const destination =
    node instanceof HTMLAnchorElement
      ? node.href
      : node.getAttribute('formaction') || node.form?.action || location.href;
  if (command.action === 'inspect') {
    const proof = crypto.randomUUID();
    observed.approval = { proof, destination };
    const details = accounts.slice(0, 20).map((item) => item.detail);
    if (accounts.length > details.length)
      details.push('另有 ' + (accounts.length - details.length) + ' 项账号或收件人信息。');
    return { text: [location.origin, label(node), ...details].join('\n'), proof };
  }
  const approval = observed.approval;
  delete observed.approval;
  if (
    !approval ||
    command.proof !== approval.proof ||
    approval.destination !== destination ||
    new URL(destination, location.href).origin !== origin
  ) {
    return refused('账号、控件或站点已变化。本次动作未执行。');
  }
  if (command.action === 'fill_ref') {
    const allowedTypes = ['text', 'search', 'email', 'number', 'tel', 'url', 'date'];
    if (!(node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement && allowedTypes.includes(node.type)) ||
        node.readOnly || /password|one-time|密码|验证码|信用卡|\bcc-/i.test(label(node) + ' ' + node.autocomplete)) {
      return refused('目标字段无法安全填写。');
    }
    const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, command.text || '');
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return node.value === command.text ? { text: '已填写并读回目标字段。' } :
      { blocked: true, text: '填写后值与要求不符，请重新读取。' };
  }
  if (command.action !== 'click_ref' || node instanceof HTMLInputElement && ['file', 'password'].includes(node.type)) {
    return refused('该动作不受支持。');
  }
  node.click();
  return { text: '点击已发出。请读取站点实际回执后再判断结果。' };
}

async function perform(grant, command) {
  try {
    const tab = await chrome.tabs.get(grant.tab);
    const window = await chrome.windows.getLastFocused();
    if (!tab.active || tab.windowId !== window.id || new URL(tab.url).origin !== grant.origin) {
      return reject('目前活动的标签页已切换或离开授权站点。');
    }
    const [reply] = await chrome.scripting.executeScript({
      target: { tabId: grant.tab, frameIds: [0] },
      func: operate,
      args: [command, grant.origin, processId + ':' + focusEpoch]
    });
    return reply?.result || { blocked: true, text: '没有读取到授权页面。' };
  } catch {
    return { blocked: true, text: '当前页面无法接管，请回到原标签页核对结果。' };
  }
}

async function poll(grant) {
  const reply = await post('/poll', grant.token, target(grant));
  if (reply.revoked) return chrome.storage.session.remove(key(grant.tab));
  if (!reply.id) return;
  await post('/result', grant.token, { ...target(grant), id: reply.id, ...await perform(grant, reply.command) });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  clearTimeout(timer);
  try {
    const grants = Object.values(await chrome.storage.session.get(null));
    await Promise.allSettled(grants.map(poll));
    if (grants.length) timer = setTimeout(() => void pump(), 600);
  } finally { pumping = false; }
}

chrome.tabs.onActivated.addListener(() => { focusEpoch++; });
chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== chrome.windows.WINDOW_ID_NONE) focusEpoch++;
});
chrome.tabs.onRemoved.addListener((tab) => void revoke(tab));
chrome.alarms.onAlarm.addListener(() => void pump());
void chrome.alarms.create('handoff', { periodInMinutes: 0.5 });

async function revoke(tab) {
  const grant = (await chrome.storage.session.get(key(tab)))[key(tab)];
  if (grant) {
    await chrome.storage.session.remove(key(tab));
    await post('/revoke', grant.token, target(grant)).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return;
  void (async () => {
    if (request.action === 'revoke') {
      await revoke(request.tab);
      return { ok: true };
    }
    if (request.action !== 'grant' || !/^[a-f0-9]{64}$/.test(request.code)) throw new Error('请输入有效的 PetPilot 配对码。');
    const tab = await chrome.tabs.get(request.tab);
    if (!tab.active) throw new Error('请先选中要接管的标签页。');
    const url = new URL(tab.url);
    if (!['https:', 'http:'].includes(url.protocol)) throw new Error('仅支持普通 HTTP(S) 网页。');
    await revoke(tab.id);
    const claim = await post('/claim', request.code, { origin: url.origin, tab: tab.id });
    if (claim.revoked) throw new Error('配对码已过期，请从 PetPilot 托盘重新复制。');
    await chrome.storage.session.set({ [key(tab.id)]: { ...claim, tab: tab.id, origin: url.origin } });
    void pump();
    return { ok: true };
  })().then(respond, (error) => respond({ error: error.message }));
  return true;
});
