const endpoint = 'http://127.0.0.1:43782';
const processId = crypto.randomUUID();
let focusEpoch = 0;
let pumping = false;
let timer;

async function post(route, token, data) {
  const response = await fetch(endpoint + route, {
    method: 'POST',
    signal: AbortSignal.timeout(4500),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (response.status === 401) return { revoked: true };
  if (!response.ok) throw new Error('授权已失效或本机应用不可用。');
  return response.json();
}

const key = (tab) => 'tab:' + tab;
const target = (grant) => ({ tab: grant.tab, sessionId: grant.sessionId });
const reject = (text) => ({ text, blocked: true, notExecuted: true });

// Only this bundled function is injected into Chrome's extension world.
async function operate(command, origin, epoch, navigation, sessionId) {
  const refused = (text) => ({ blocked: true, notExecuted: true, text });
  if (location.origin !== origin) return refused('页面已离开授权站点。');
  if (globalThis.petPilotHandoff?.sessionId !== sessionId) {
    globalThis.petPilotHandoff = { sessionId, refs: new Map(), accounts: [] };
  }
  const state = globalThis.petPilotHandoff;
  const plan = state.plan;
  delete state.plan;
  // Consume the baseline even on a failed check or an intervening command.
  const priorRead = state.read;
  delete state.read;
  const priorFollow = state.follow;
  delete state.follow;
  const priorPage = state.page;
  delete state.page;
  const scrolling = command.action === 'scroll_rows' || 'scrollRows' in command;
  const advancing = command.action === 'next_page' || command.action === 'scroll_rows';
  const paginating = advancing || scrolling || 'pagination' in command || 'advanceId' in command;
  const normalize = (text) => (text || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  const trim = (text) => normalize(text).slice(0, 100);
  // A wrapping label can include the entire option list or a textarea's old
  // contents. Only the caption names the control.
  const caption = (item) => {
    const text = [];
    const walker = document.createTreeWalker(item, NodeFilter.SHOW_TEXT);
    for (let leaf = walker.nextNode(); leaf; leaf = walker.nextNode()) {
      if (!leaf.parentElement.closest('select,textarea,script,style,[hidden],[aria-hidden=true]'))
        text.push(leaf.data);
    }
    return text.join('');
  };
  const label = (node) =>
    trim(
      node.getAttribute('aria-label') ||
        [...(node.labels || [])].map(caption).join(' ').trim() ||
        (node.getAttribute('aria-labelledby') || '')
          .split(/\s+/)
          .filter(Boolean)
          .map((id) => document.getElementById(id)?.textContent)
          .join(' ') ||
        (!node.matches('textarea,select') && node.innerText) ||
        node.getAttribute('title') ||
        node.getAttribute('placeholder') ||
        node.getAttribute('name')
    );
  const visible = (node) => {
    const box = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    return (
      node.isConnected &&
      box.width > 0 &&
      box.height > 0 &&
      style.visibility === 'visible' &&
      style.display !== 'none' &&
      node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    );
  };
  const exposed = (node) => {
    const box = node.getBoundingClientRect();
    const left = Math.max(0, box.left);
    const right = Math.min(innerWidth, box.right);
    const top = Math.max(0, box.top);
    const bottom = Math.min(innerHeight, box.bottom);
    if (right <= left || bottom <= top) return false;
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return hit === node || (hit && node.contains(hit));
  };
  // The excerpt also contains the page title and synthesized control labels.
  // Only independently rendered page text can establish a receipt.
  const hasReceipt = (body, expected) => {
    if (!body.split(/\r?\n/).some((line) => normalize(line) === expected)) return false;
    const control =
      'a,button,input,textarea,option,select,[contenteditable],[role="button"],[role="link"],[role="textbox"],[aria-hidden="true"],[inert]';
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let leaf = walker.nextNode(); leaf; leaf = walker.nextNode()) {
      const part = normalize(leaf.data);
      if (!part || !(part.includes(expected) || expected.startsWith(part))) continue;
      let item = leaf.parentElement;
      if (!item || item.closest(control) || !visible(item)) continue;
      if (leaf.data.split(/\r?\n/).some((line) => normalize(line) === expected)) return true;
      // Receipts can contain inline formatting, e.g. a bold order number.
      for (let depth = 0; depth < 4 && item && item !== document.body; depth++, item = item.parentElement) {
        if (item.querySelector(control) || item.textContent.length > 2048) break;
        if (normalize(item.innerText) === expected && [...item.querySelectorAll('*')].every(visible))
          return true;
      }
    }
    return false;
  };
  const isLogin = () =>
    [...document.querySelectorAll('input[type=password],input[autocomplete=one-time-code]')].some(visible);
  if (isLogin()) {
    state.refs.clear();
    delete state.dispatched;
    delete state.batch;
    return { ...refused('请在授权的原标签页完成登录或验证，然后从检查点继续。'), login: true };
  }
  // Keep exact nodes and full comparison values in Chrome's isolated extension world.
  // The accessible name often stays fixed while the selected account changes.
  const readAccounts = () => {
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
      const showValue = item.matches('input:not([type=checkbox],[type=radio]),textarea');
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
    return accounts;
  };
  const accounts = readAccounts();
  const sameAccounts = (prior, current = accounts) =>
    prior.length === current.length &&
    current.every(
      ({ node, identity }, index) => node === prior[index].node && identity === prior[index].identity
    );
  if (paginating) {
    state.refs.clear();
    return readPage();
  }
  const detailGroups =
    'article,section,main,li,fieldset,[role=article i],[role=region i],[role=group i],[role=listitem i],[data-record-id]';
  if (command.readOnly !== undefined || command.readId !== undefined || command.followId !== undefined) {
    state.refs.clear();
    const checking = command.readId !== undefined;
    const following = command.followId !== undefined;
    if (
      command.action !== 'snapshot' ||
      command.readOnly !== true ||
      (checking && following) ||
      Object.keys(command).some((key) => !['action', 'readOnly', 'readId', 'followId'].includes(key))
    )
      return refused('只读核验不能与其他操作混用。');
    // Between questions the user may focus PetPilot and the page may
    // change. Start a new two-read check in the same document and account.
    if (
      following &&
      (!priorFollow ||
        command.followId !== priorFollow.id ||
        priorFollow.url !== location.href ||
        priorFollow.expires <= Date.now() ||
        !sameAccounts(priorFollow.accounts))
    )
      return refused('追问所需的页面或账号已变化，请重新指定查询对象。');
    if (
      document.hidden ||
      !document.body ||
      (checking &&
        (!priorRead ||
          priorRead.id !== command.readId ||
          priorRead.url !== location.href ||
          priorRead.epoch !== epoch ||
          priorRead.expires <= Date.now() ||
          !sameAccounts(priorRead.accounts)))
    )
      return refused('原只读记录已失效，请回到授权标签页重新读取。');

    // Share opaque source labels only along this two-read/follow-up chain.
    // Keep DOM references and business captions in Chrome's isolated world.
    const previous = (checking ? priorRead : following ? priorFollow : undefined)?.sources;
    const sources = new WeakMap();
    const sourceTitle = (node) =>
      node && [
        node.id,
        node.getAttribute('data-record-id'),
        node.getAttribute('aria-label'),
        node.getAttribute('aria-labelledby'),
        node
          .getAttribute('aria-labelledby')
          ?.split(/\s+/)
          .map((id) => document.getElementById(id)?.innerText),
        node.caption?.innerText,
        node.querySelector(':scope > :is(h1,h2,h3,h4,h5,h6,[role=heading i])')?.innerText
      ];
    const sourceId = (node) => {
      if (sources.has(node)) return sources.get(node).id;
      const old = previous?.get(node);
      const region = node.parentElement?.closest(detailGroups);
      const title = JSON.stringify([sourceTitle(node), sourceTitle(region)]);
      const id =
        old && old.parent === node.parentElement && old.region === region && old.title === title
          ? old.id
          : crypto.randomUUID();
      sources.set(node, { id, title, parent: node.parentElement, region });
      return id;
    };
    const snapshot = readBody(undefined, sourceId);
    if (snapshot.blocked) return snapshot;
    const { text, readTables, readSources } = snapshot;
    if (checking) {
      if (
        priorRead.text !== text ||
        JSON.stringify(priorRead.readTables) !== JSON.stringify(readTables) ||
        JSON.stringify(priorRead.readSources) !== JSON.stringify(readSources)
      )
        return refused('页面正文或表格已改变，请重新读取。');
      const followId = crypto.randomUUID();
      state.follow = { id: followId, url: location.href, accounts, sources, expires: Date.now() + 600_000 };
      return { ...snapshot, readId: priorRead.id, followId };
    }
    const readId = crypto.randomUUID();
    state.read = {
      id: readId,
      url: location.href,
      epoch,
      accounts,
      text,
      readTables,
      readSources,
      sources,
      expires: Date.now() + 90_000
    };
    return { ...snapshot, readId, ...(following && { followId: priorFollow.id }) };
  }

  function rendered(node) {
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    return (
      node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      box.width > 0 &&
      box.height > 0 &&
      box.right + scrollX > 0 &&
      box.bottom + scrollY > 0 &&
      style.clip === 'auto' &&
      style.clipPath === 'none' &&
      !style.filter.includes('opacity(0)') &&
      !(['clip', 'hidden'].includes(style.overflowX) && node.scrollWidth > node.clientWidth) &&
      !(['clip', 'hidden'].includes(style.overflowY) && node.scrollHeight > node.clientHeight) &&
      style.fontSize !== '0px' &&
      !/(?:^rgba\(.*,|\/)\s*0\)$/.test(style.webkitTextFillColor || style.color)
    );
  }

  function readBody(pager, sourceId) {
    // Keep rendered body text separate from the title, control descriptions
    // and form values used by the interactive snapshot.
    const excluded =
      'title,h1,h2,h3,h4,h5,h6,script,style,template,noscript,svg,canvas,iframe,object,embed,' +
      'header,footer,nav,aside,menu,a,button,input,label,legend,textarea,select,option,datalist,summary,output,' +
      '[hidden],[inert],[aria-hidden="true" i],[contenteditable],[onclick],[aria-haspopup],' +
      '[role=heading i],[role=navigation i],[role=banner i],[role=menu i],[role=menuitem i],' +
      '[role=link i],[role=button i],[role=textbox i],[role=combobox i],[role=listbox i],' +
      '[role=checkbox i],[role=radio i],[role=switch i],[role=tab i],[role=toolbar i],[role=option i]';
    const labels = new Set();
    for (const node of document.querySelectorAll('[aria-labelledby]')) {
      if (!node.matches(excluded)) continue;
      for (const id of node.getAttribute('aria-labelledby').split(/\s+/)) if (id) labels.add(id);
    }
    const readable = (node) =>
      node !== pager && !labels.has(node.id) && !node.matches(excluded) && rendered(node);
    const readLines = [];
    const readTables = [];
    const readSources = [];
    let headerSize = 0;
    let length = 0;
    let overflow = false;
    const add = (value, owner) => {
      const line = normalize(value);
      if (!line || /@[tb]\d+\b|[\u200b\u202a-\u202e\u2066-\u2069]/iu.test(line)) return;
      length += line.length + (readLines.length ? 1 : 0);
      if (line.length > 500 || readLines.length >= 120 || length > 14000) overflow = true;
      else {
        readLines.push(line);
        if (sourceId) readSources.push(sourceId(owner));
      }
    };
    // Do not reduce a partially hidden or interactive cell to a different
    // value. Reject ambiguous column mappings, including merged cells.
    const field = (node, container) => {
      for (let parent = node; parent !== container; parent = parent.parentElement) {
        if (!readable(parent)) return '';
      }
      if (node.querySelector('table,dl,br') || ![...node.querySelectorAll('*')].every(readable)) return '';
      const value = normalize(node.innerText);
      return value.includes('|') ? '' : value;
    };
    // A plain identifier can be wrapped in a link to its detail page. Only
    // its visible text is evidence. Never follow or serialize the destination.
    const linkedId = (cell, name, container) => {
      if (!/(?:编号|单号|序列号|号|(?:^|[ _-])(?:id|sku|number))$/iu.test(name)) return '';
      for (let parent = cell; parent !== container; parent = parent.parentElement) {
        if (!readable(parent)) return '';
      }
      const link = cell.firstElementChild;
      if (
        !link?.matches('a[href]') ||
        cell.childElementCount !== 1 ||
        link.childElementCount ||
        link.matches(
          '[download],[onclick],[hidden],[inert],[contenteditable],[aria-hidden=true i],[role],[aria-label],[aria-labelledby]'
        ) ||
        link.origin !== location.origin ||
        !/^https?:$/.test(link.protocol) ||
        !rendered(link) ||
        labels.has(link.id)
      )
        return '';
      const value = normalize(link.innerText);
      return value === normalize(cell.textContent) &&
        /^[\p{L}\p{N}_.\/-]{1,80}$/u.test(value) &&
        /\d/.test(value)
        ? value
        : '';
    };
    const captionKey = (name) => name.replace(/[：:]$/, '').trim();
    const table = (node) => {
      const [header, ...rows] = node.rows;
      if (!header || !header.cells.length) return;
      const values = (row) =>
        [...row.cells].map((cell) => (cell.colSpan === 1 && cell.rowSpan === 1 ? field(cell, node) : ''));
      // Detail views often use a row header followed by a single value.
      if (header.cells[1]?.tagName === 'TD') {
        const entries = [header, ...rows];
        if (
          !entries.every(
            ({ cells }) =>
              cells.length === 2 &&
              cells[0].tagName === 'TH' &&
              cells[0].scope !== 'col' &&
              cells[1].tagName === 'TD'
          )
        )
          return;
        for (const entry of entries) {
          if (overflow) return;
          const [name, value] = values(entry);
          if (captionKey(name) && value) add(captionKey(name) + '：' + value, node);
        }
        return;
      }
      if ([...header.cells].some((cell) => cell.tagName !== 'TH')) return;
      const names = values(header).map(captionKey);
      if (
        !names.every((name) => name && name.length <= 80 && !/[:：|\p{Cc}\p{Cf}]|@[tb]\d+\b/iu.test(name)) ||
        new Set(names.map((name) => name.toLowerCase())).size !== names.length
      )
        return;
      // Keep original column indexes until after binding. Omit a dedicated
      // action column only if every row consists exclusively of controls.
      const omitted = new Set();
      if (paginating) {
        for (const [index, name] of names.entries()) {
          if (!/^(?:操作|动作|actions?|controls?)$/i.test(name)) continue;
          const controlsOnly = rows.every((row) => {
            const cell = row.cells[index];
            return (
              cell?.childElementCount &&
              [...cell.childNodes].every((node) =>
                node.nodeType === Node.TEXT_NODE
                  ? !node.data.trim()
                  : node.nodeType === Node.ELEMENT_NODE && node.matches('button,a[href]') && visible(node)
              )
            );
          });
          if (controlsOnly) omitted.add(index);
        }
      }
      const headers = names.filter((_, index) => !omitted.has(index));
      const start = readLines.length;
      let complete =
        !node.closest('[aria-busy="true" i],[aria-colcount]') &&
        !node.querySelector('[aria-colindex],tfoot') &&
        (scrolling ||
          (!node.closest('[aria-rowcount],[data-virtualized]') && !node.querySelector('[aria-rowindex]')));
      for (const row of rows) {
        if (overflow) return;
        if (row.closest('[hidden],[aria-hidden="true" i]') || getComputedStyle(row).display === 'none') {
          if (paginating) complete = false;
          continue;
        }
        if (
          row.cells.length !== names.length ||
          [...row.cells].some((cell) => cell.tagName !== 'TD' || cell.rowSpan !== 1 || cell.colSpan !== 1)
        ) {
          complete = false;
          break;
        }
        // Bind by the original column index before dropping any unreadable
        // cells. An Actions column with buttons must not shift the other fields.
        const parts = values(row).flatMap((cell, index) => {
          if (omitted.has(index)) return [];
          const value = cell || linkedId(row.cells[index], names[index], node);
          return value ? [names[index] + '：' + value] : [];
        });
        if (paginating && parts.length !== headers.length) complete = false;
        const before = readLines.length;
        if (parts.length) add(parts.join(' | '), node);
        if (readLines.length === before) complete = false;
      }
      const count = readLines.length - start;
      if (!count) return;
      headerSize += names.reduce((total, name) => total + name.length, 0);
      if (readTables.length >= 24 || names.length > 40 || headerSize > 6000) {
        overflow = true;
        return;
      }
      readTables.push({ start, count, headers, complete });
    };
    const definitions = (node) => {
      const items = [...node.querySelectorAll('dt,dd')].filter((item) => item.closest('dl') === node);
      for (let index = 0; index < items.length; index += 2) {
        const term = items[index];
        const detail = items[index + 1];
        if (overflow || term.tagName !== 'DT' || detail?.tagName !== 'DD') return;
        const name = captionKey(field(term, node));
        const value = field(detail, node);
        if (name && value) add(name + '：' + value, node);
      }
    };
    let pending = '';
    let owner;
    let incomplete = false;
    const flush = () => {
      if (!incomplete && pending) add(pending, owner);
      pending = '';
      owner = undefined;
      incomplete = false;
    };
    const append = (text, node) => {
      if (sourceId && text.trim()) {
        // Group sibling lines of a detail card, but keep distinct wrappers
        // separate even when the page uses plain divs for its records.
        const block = node.closest('p,div,pre,' + detailGroups);
        const container = (block?.matches(detailGroups) ? block : block?.parentElement) || document.body;
        if (owner && owner !== container) incomplete = true;
        owner = container;
      }
      pending += text;
    };
    const visit = (node, depth) => {
      if (depth > 128) {
        overflow = true;
        return;
      }
      if (node.tagName === 'BR') return flush();
      if (!readable(node)) {
        // An excluded inline fragment must not turn a partial field into a
        // complete one (e.g. a visible prefix of an order number).
        incomplete = true;
        return;
      }
      const style = getComputedStyle(node);
      const block = style.display !== 'inline';
      if (block) flush();
      if (node.tagName === 'TABLE') return table(node);
      if (node.tagName === 'DL') return definitions(node);
      for (const child of node.childNodes) {
        if (overflow) return;
        if (child.nodeType === Node.ELEMENT_NODE) visit(child, depth + 1);
        if (child.nodeType !== Node.TEXT_NODE) continue;
        if (/^(pre|break-spaces)/.test(style.whiteSpace) && child.data.includes('\n')) {
          for (const [index, part] of child.data.split('\n').entries()) {
            if (overflow) return;
            if (index) flush();
            append(part, node);
          }
        } else append(child.data, node);
      }
      if (block) flush();
    };
    if (!document.documentElement.matches(excluded)) visit(document.body, 0);
    flush();
    if (overflow) return refused('可见正文超出只读核验范围，请先缩小页面结果范围。');
    if (!readLines.length) return refused('没有可独立核验的可见正文。');
    return { text: readLines.join('\n'), readLines, readTables, ...(sourceId && { readSources }) };
  }

  // Page numbers come from the rendered pager, never from body prose, a URL,
  // or a label supplied by the caller. Only the native forward button can act.
  function inspectPage() {
    const pagers = document.querySelectorAll('[aria-label="分页"],[aria-label="pagination" i]');
    const [pager] = pagers;
    const tables = document.querySelectorAll('table');
    const [table] = tables;
    const rect = pager?.getBoundingClientRect();
    const offscreen = rect && (rect.top >= innerHeight || rect.bottom <= 0);
    if (
      pagers.length !== 1 ||
      tables.length !== 1 ||
      !pager.matches('nav,div,section,[role=navigation i]') ||
      pager.closest(
        'form,[role=form i],a,label,button,[contenteditable],[inert],[hidden],[aria-hidden=true i],[aria-disabled=true i]'
      ) ||
      pager.querySelector(
        'form,a,input,select,textarea,label,[contenteditable],[hidden],[inert],[aria-hidden=true i],[role]:not(button)'
      ) ||
      ![pager, ...pager.querySelectorAll('*')].every((node) => rendered(node) && (offscreen || exposed(node)))
    )
      return;
    let next;
    let selected;
    let numbers = 0;
    for (const button of pager.querySelectorAll('button')) {
      const name = normalize(button.innerText);
      if (
        !(button instanceof HTMLButtonElement) ||
        button.type !== 'button' ||
        button.form ||
        button.matches(
          '[form],[formaction],[formmethod],[formtarget],[formenctype],[formnovalidate],[command],[commandfor],[popovertarget],[aria-labelledby],[role]'
        ) ||
        name !== label(button) ||
        name !== normalize(button.textContent) ||
        (button.title && normalize(button.title) !== name)
      )
        return;
      if (/^[1-9]\d?$/.test(name)) {
        numbers++;
        if (Number(name) !== numbers || numbers > 20) return;
        if (button.getAttribute('aria-current') === 'page') {
          if (selected) return;
          selected = numbers;
        } else if (button.hasAttribute('aria-current') && button.getAttribute('aria-current') !== 'false')
          return;
        continue;
      }
      if (/^(?:上一页|previous(?: page)?)$/i.test(name)) continue;
      if (next || !/^(?:下一页|next(?: page)?)$/i.test(name)) return;
      next = button;
    }
    const walker = document.createTreeWalker(pager, NodeFilter.SHOW_TEXT);
    let position = '';
    for (let leaf = walker.nextNode(); leaf; leaf = walker.nextNode()) {
      if (!leaf.parentElement.closest('button')) position += leaf.data;
    }
    position = normalize(position);
    const match =
      /^第\s*([1-9]\d*)\s*页\s*[，,]\s*共\s*([1-9]\d*)\s*页$/.exec(position) ||
      /^page ([1-9]\d*) of ([1-9]\d*)$/i.exec(position) ||
      /^([1-9]\d*)\s*\/\s*([1-9]\d*)$/.exec(position);
    if (!match && (position || !numbers || !selected)) return;
    const index = match ? Number(match[1]) : selected;
    const total = match ? Number(match[2]) : numbers;
    if (numbers && (numbers !== total || selected !== index)) return;
    const enabled = next && !next.matches(':disabled') && !next.closest('[aria-disabled=true i]');
    const hasMore = index < total;
    if (index > total || total > 20 || Boolean(enabled) !== hasMore) return;

    const body = readBody(pager);
    if (body.blocked || body.readTables.length !== 1 || !body.readTables[0].complete) return;
    const { start, count, headers } = body.readTables[0];
    return {
      pager,
      next,
      table,
      offscreen,
      caption: normalize(pager.innerText),
      headers: JSON.stringify(headers),
      rows: body.readLines.slice(start, start + count),
      snapshot: { ...body, page: { index, total } }
    };
  }

  // aria-rowcount includes the header. In the bridge we count data
  // records from 1. A scroll must preserve at least one known row.
  function inspectRange() {
    const tables = document.querySelectorAll('table');
    if (tables.length !== 1 || document.querySelector('[aria-label="分页"],[aria-label="pagination" i]'))
      return;
    const [table] = tables;
    const integer = (node, key) => {
      const value = node.getAttribute(key);
      return /^[1-9]\d{0,3}$/.test(value) ? Number(value) : 0;
    };
    const total = integer(table, 'aria-rowcount') - 1;
    if (total < 1 || total > 2400 || table.rows.length > 121) return;
    const [header, ...rows] = table.rows;
    if (!rows.length || (header.hasAttribute('aria-rowindex') && integer(header, 'aria-rowindex') !== 1))
      return;
    const start = integer(rows[0], 'aria-rowindex') - 1;
    const end = start + rows.length - 1;
    if (start < 1 || end > total || rows.some((row, i) => integer(row, 'aria-rowindex') !== start + i + 1))
      return;
    let scroller = table.parentElement;
    while (scroller && !/^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (
      !scroller ||
      !exposed(scroller) ||
      !visible(scroller) ||
      (end < total &&
        (rows.length < 2 || scroller.scrollHeight <= scroller.clientHeight + scroller.scrollTop))
    )
      return;
    const body = readBody();
    if (body.blocked || body.readTables.length !== 1) return;
    const [source] = body.readTables;
    if (!source.complete || rows.length !== source.count) return;
    // Limit movement by both the viewport and the actual mounted window.
    const distance = rows.at(-1).getBoundingClientRect().top - rows[0].getBoundingClientRect().top;
    const step = Math.floor(Math.min(distance, scroller.clientHeight * 0.7));
    if (step <= 0 && end < total) return;
    return {
      table,
      scroller,
      step,
      top: scroller.scrollTop,
      headers: JSON.stringify(source.headers),
      rows: body.readLines.slice(source.start, source.start + source.count),
      snapshot: { ...body, range: { start, end, total } }
    };
  }

  async function readPage() {
    const checking = 'readId' in command;
    const mode = scrolling ? 'scrollRows' : 'pagination';
    const valid = advancing
      ? Object.keys(command).length === 2 && typeof command.advanceId === 'string'
      : command.action === 'snapshot' &&
        command.readOnly === true &&
        command[mode] === true &&
        Object.keys(command).every((key) => ['action', 'readOnly', mode, 'readId'].includes(key));
    if (!valid) return refused('分页核验不能与其他操作混用。');
    const url = location.href;
    const inspect = scrolling ? inspectRange : inspectPage;
    const current = !document.hidden && document.body && inspect();
    if (!current) {
      const tableIssue = scrolling ? 'rowBounds' : 'pager';
      return { ...refused('未能确定完整的表格范围。'), tableIssue };
    }
    const { index, total } = current.snapshot.page ?? current.snapshot.range;
    const range = current.snapshot.range;
    const samePage = (a, b) =>
      a.scroller === b.scroller &&
      a.top === b.top &&
      a.step === b.step &&
      a.pager === b.pager &&
      a.next === b.next &&
      a.table === b.table &&
      a.caption === b.caption &&
      JSON.stringify(a.snapshot) === JSON.stringify(b.snapshot);
    const begin = (view) => {
      const readId = crypto.randomUUID();
      state.page = { readId, url, epoch, accounts, view, expires: Date.now() + 90_000 };
      return { ...view.snapshot, readId };
    };
    if (!checking && !advancing) {
      const atStart = range ? range.start === 1 && current.top === 0 : index === 1;
      return atStart ? begin(current) : { ...refused('请先回到列表开头。'), tableIssue: 'notAtStart' };
    }
    if (
      !priorPage ||
      (advancing
        ? priorPage.advanceId !== command.advanceId
        : !priorPage.readId || priorPage.readId !== command.readId) ||
      priorPage.epoch !== epoch ||
      priorPage.url !== url ||
      priorPage.expires <= Date.now() ||
      !sameAccounts(priorPage.accounts) ||
      !samePage(priorPage.view, current)
    )
      return { ...refused('读取期间页面已改变。'), tableIssue: 'changed' };
    if (checking) {
      const result = { ...current.snapshot, readId: priorPage.readId };
      if ((range ? range.end : index) === total) return result;
      const advanceId = crypto.randomUUID();
      state.page = { advanceId, url, epoch, accounts, view: current, expires: priorPage.expires };
      return { ...result, advanceId };
    }

    // A pager may change its number before replacing the rows. Wait for two
    // matching observations of the new data, without ever retrying the click.
    const interrupted = { blocked: true, text: '未能核实相邻记录。', tableIssue: 'changed' };
    let cancelled = false;
    const prevent = (event) => {
      cancelled = true;
      if (event.userInitiated) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    window.addEventListener('submit', prevent, true);
    window.navigation.addEventListener('navigate', prevent, true);
    try {
      const deadline = Date.now() + 2_000;
      let candidate;
      if (scrolling) {
        current.scroller.scrollBy({ top: current.step, behavior: 'instant' });
      } else if (current.offscreen) {
        // Scrolling can trigger asynchronous rerenders. Return to the worker
        // to recheck the tab and focus epoch before attempting a click.
        if (priorPage.repositioned) return interrupted;
        current.pager.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        await new Promise((resolve) => setTimeout(resolve, 150));
        const visiblePage = inspectPage();
        if (
          cancelled ||
          document.hidden ||
          location.href !== url ||
          isLogin() ||
          !sameAccounts(accounts, readAccounts()) ||
          !visiblePage ||
          visiblePage.offscreen ||
          !samePage(current, visiblePage)
        )
          return { ...refused('滚动后页面已改变，没有点击下一页。'), tableIssue: 'changed' };
        const repositionId = crypto.randomUUID();
        state.page = { ...priorPage, advanceId: repositionId, repositioned: true };
        return { repositionId };
      } else current.next.click();
      do {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (
          cancelled ||
          globalThis.petPilotHandoff !== state ||
          document.hidden ||
          !document.body ||
          location.href !== url ||
          isLogin() ||
          !sameAccounts(accounts, readAccounts())
        )
          return interrupted;
        const view = inspect();
        if (view) {
          if (view.headers !== current.headers || view.pager !== current.pager) return interrupted;
          let ready;
          if (range) {
            const part = view.snapshot.range;
            if (
              view.table !== current.table ||
              view.scroller !== current.scroller ||
              part.total !== total ||
              part.start < range.start ||
              part.start > range.end ||
              view.top <= current.top
            )
              return interrupted;
            const overlap = range.end - part.start + 1;
            if (
              overlap > view.rows.length ||
              current.rows.slice(-overlap).some((line, i) => line !== view.rows[i])
            )
              return interrupted;
            ready = part.end > range.end;
          } else {
            const page = view.snapshot.page;
            if (page.total !== total || (page.index !== index && page.index !== index + 1))
              return interrupted;
            ready = page.index === index + 1 && view.rows.every((row) => !current.rows.includes(row));
          }
          if (ready) {
            if (candidate && samePage(candidate, view)) return begin(view);
            candidate = view;
            continue;
          }
        }
        candidate = undefined;
      } while (Date.now() < deadline);
      return { ...interrupted, tableIssue: 'noProgress' };
    } finally {
      window.removeEventListener('submit', prevent, true);
      window.navigation.removeEventListener('navigate', prevent, true);
    }
  }

  const accountDetails = () => {
    const details = accounts.slice(0, 20).map((item) => item.detail);
    if (accounts.length > details.length)
      details.push('另有 ' + (accounts.length - details.length) + ' 项账号或收件人信息。');
    return details;
  };
  // Capture the destination and every associated control once per form.
  const formScope = (node) => node.form || node.closest('form,[role=form],dialog,[role=dialog]') || document;
  const capture = (node) => {
    const form = node.form || node.closest('form');
    const destination =
      node instanceof HTMLAnchorElement
        ? node.href
        : (node.hasAttribute('formaction') && node.formAction) || form?.action || location.href;
    if (new URL(destination, location.href).origin !== origin) return undefined;
    // Sensitive values never leave the isolated world. Include controls linked
    // via form=, not just descendants. Compare both node identity and value.
    const controls = form
      ? [...form.elements]
      : [...formScope(node).querySelectorAll('input,select,textarea,[contenteditable=true]')];
    if (!controls.includes(node)) controls.push(node);
    const inputs = controls.map((field) => ({
      field,
      value: field.value,
      checked: field.checked,
      selected: field.selectedOptions?.[0],
      selectedLabel: field.selectedOptions?.[0]?.label,
      contents: JSON.stringify([
        field.type,
        field.name,
        field.id,
        field.indeterminate,
        field.disabled,
        field.readOnly,
        field.autocomplete,
        field.getAttribute('aria-label'),
        field.getAttribute('aria-checked'),
        field.isContentEditable ? field.innerText : null,
        field.files && [...field.files].map((file) => [file.name, file.size, file.lastModified]),
        field.multiple &&
          field.selectedOptions &&
          [...field.selectedOptions].map((item) => [item.value, item.label])
      ])
    }));
    const routing = JSON.stringify([
      destination,
      node.formMethod,
      node.formTarget,
      node.target,
      form?.method,
      form?.target,
      form?.enctype,
      node.formEnctype,
      node.formNoValidate
    ]);
    return { form, destination, inputs, routing };
  };
  const matches = (prior, current) =>
    prior.form === current?.form &&
    prior.routing === current?.routing &&
    prior.inputs.length === current.inputs.length &&
    prior.inputs.every(({ field, contents, value, checked, selected, selectedLabel }, index) => {
      const item = current.inputs[index];
      return (
        item.field === field &&
        item.contents === contents &&
        item.value === value &&
        item.checked === checked &&
        item.selectedLabel === selectedLabel &&
        item.selected === selected
      );
    });
  const isTextField = (node) =>
    node instanceof HTMLTextAreaElement ||
    (node instanceof HTMLInputElement &&
      ['text', 'search', 'email', 'number', 'tel', 'url', 'date'].includes(node.type));
  const kindOf = (node) => {
    if (isTextField(node)) return 'text';
    if (node instanceof HTMLSelectElement && !node.multiple) return 'select';
    if (node instanceof HTMLInputElement && node.type === 'checkbox' && !node.indeterminate)
      return 'checkbox';
  };
  // Keep the option object and its private value in Chrome. An identical
  // caption on another option is not enough to carry an approval across.
  const choices = (node) =>
    [...node.options].flatMap((option) => {
      if (
        option.matches(':disabled') ||
        option.closest('[hidden],[aria-hidden=true],[aria-disabled=true],optgroup[disabled]')
      )
        return [];
      const group = option.closest('optgroup');
      if (
        getComputedStyle(option).display === 'none' ||
        (group && getComputedStyle(group).display === 'none')
      )
        return [];
      const title = normalize(option.label);
      return title && title.length <= 100 ? [{ option, title, value: option.value }] : [];
    });
  const uniqueChoice = (options, title) => {
    const matches = options.filter((entry) => entry.title === title);
    if (matches.length === 1) return matches[0];
  };
  const sameChoice = (node, choice) => {
    const current = uniqueChoice(choices(node), choice.title);
    return current?.option === choice.option && current.value === choice.value;
  };
  const validField = ({ node, name, form, destination, scope, kind, choice, value, fieldName, id }) =>
    kind &&
    kindOf(node) === kind &&
    node.name === fieldName &&
    node.id === id &&
    (kind !== 'select' || sameChoice(node, choice)) &&
    (kind !== 'checkbox' || (node.value === value && !node.closest('a[href],button'))) &&
    visible(node) &&
    !node.readOnly &&
    !node.matches(':disabled') &&
    !node.closest('[inert],[aria-disabled=true],[aria-readonly=true]') &&
    node.form === form &&
    formScope(node) === scope &&
    (form?.action || location.href) === destination &&
    name &&
    name === label(node) &&
    !/password|passcode|one-time|密码|口令|验证码|信用卡|银行卡|\bcc-|card[-_ ]?number|(?:^|[^a-z])(?:otp|cvc|cvv)(?:[^a-z]|$)/i.test(
      [name, node.autocomplete, node.name, node.id, node.placeholder].join(' ')
    );
  const matchesEdit = (item) => {
    if (item.kind === 'checkbox') return item.node.checked === item.checked;
    if (item.kind === 'select') return item.node.selectedOptions[0] === item.choice.option;
    return item.node.value === item.text;
  };
  // Input listeners can also silently clear siblings the user did not approve
  // editing. Keep their identities and original values local to this document.
  const otherFields = (context, items) =>
    context.inputs.filter(
      ({ field }) =>
        !items.some(({ node }) => node === field) &&
        visible(field) &&
        field.matches(
          'input:not([type=button],[type=submit],[type=reset]),textarea,select,[contenteditable=true]'
        )
    );
  const verifyFields = (id) => {
    const batch = state.batch;
    if (
      !id ||
      !batch ||
      batch.id !== id ||
      batch.url !== location.href ||
      !sameAccounts(batch.accounts) ||
      batch.expires < Date.now()
    )
      return;
    const current = capture(batch.items[0].node);
    if (!current || !matches(batch.others, { ...current, inputs: otherFields(current, batch.items) })) return;
    return batch.items.map((item) => Boolean(validField(item) && matchesEdit(item)));
  };
  const expected = normalize(command.receipt);
  const accountValues = () => JSON.stringify(accounts.map((account) => account.identity));
  if (command.action === 'snapshot') {
    const fieldChecks = verifyFields(command.fillId);
    const body = document.body?.innerText || '';
    // Compare to the dispatch first. A plain observation must not reset the
    // baseline of a pending action to whichever account is currently shown.
    if (
      state.dispatched &&
      (!sameAccounts(state.dispatched.accounts) ||
        state.dispatched.url !== location.href ||
        Date.now() > state.dispatched.expires)
    ) {
      delete state.dispatched;
    }
    if (
      navigation &&
      !state.url &&
      navigation.destination === location.href &&
      navigation.identities === accountValues() &&
      navigation.expires >= Date.now()
    ) {
      state.dispatched = { ...navigation, accounts, url: location.href };
    }
    const dispatched = state.dispatched;
    const verified =
      dispatched &&
      dispatched.id === command.receiptId &&
      dispatched.receipt === expected &&
      hasReceipt(body, expected);
    state.refs.clear();
    state.accounts = accounts;
    state.url = location.href;
    state.pageText = normalize(body);
    const controls = [...document.querySelectorAll('a[href],button,input,textarea,select,[role=button]')]
      .filter((node) => visible(node) && node.type !== 'hidden' && node.type !== 'password')
      .slice(0, 120);
    const fieldTargets = [];
    let optionBudget = 5200;
    const lines = controls.map((node, index) => {
      const ref = 't' + (index + 1);
      const name = label(node);
      const kind = kindOf(node);
      const observed = { node, label: name, epoch, kind, form: node.form, id: node.id, fieldName: node.name };
      state.refs.set(ref, observed);
      const line = '@' + ref + ' ' + node.tagName.toLowerCase() + ' ' + name;
      if (!name) return line;
      if (
        node.matches('select[multiple],input[type=radio],input:indeterminate') ||
        (kind && accounts.some((account) => account.node === node))
      ) {
        fieldTargets.push({ ref, label: name, kind: 'manual' });
        return line + ' [需手动确认]';
      }
      if (!kind) return line;
      if (kind === 'select') {
        const available = choices(node);
        const options = available.map(({ title }) => title);
        const list = JSON.stringify(options);
        if (options.length > 120 || list.length > optionBudget) {
          fieldTargets.push({ ref, label: name, kind: 'manual' });
          return line + ' [选项过多，需手动选择]';
        }
        optionBudget -= list.length;
        observed.choices = available;
        observed.selected = node.selectedOptions[0];
        fieldTargets.push({ ref, label: name, kind, options });
        const current = available.find(({ option }) => option === observed.selected);
        return (
          line + (current ? ' [当前 ' + JSON.stringify(current.title) + ']' : '') + ' [可选 ' + list + ']'
        );
      }
      if (kind === 'checkbox') {
        observed.value = node.value;
        observed.checked = node.checked;
        fieldTargets.push({ ref, label: name, kind, checked: node.checked });
        return line + (node.checked ? ' [已勾选]' : ' [未勾选]');
      }
      fieldTargets.push({ ref, label: name });
      return line;
    });
    return {
      fieldTargets,
      supportsChoices: true,
      fieldChecks,
      fillId: fieldChecks ? command.fillId : undefined,
      receiptId: verified ? dispatched.id : undefined,
      text: [document.title, location.origin, ...lines, body.slice(0, 4200)].join('\n')
    };
  }
  if (state.url !== location.href || !sameAccounts(state.accounts)) {
    state.refs.clear();
    return refused('账号、收件人或页面已变化。请重新读取网页。');
  }
  // Keep requested values only in the isolated world. The approval token
  // commits to the ordered nodes, intended edits, and the whole original form.
  if (command.action === 'inspect_fields') {
    const fields = command.fields;
    if (
      !Array.isArray(fields) ||
      !fields.length ||
      fields.length > 12 ||
      (command.fillId && !verifyFields(command.fillId))
    ) {
      return refused('请重新读取原表单，核对填写目标。');
    }
    const items = command.fillId ? [...state.batch.items] : [];
    const edits = [];
    const labels = [];
    let size = 0;
    for (const field of fields) {
      const observed = state.refs.get(field?.ref);
      if (!observed || observed.epoch !== epoch || Object.keys(field).length !== 2) {
        return refused('请使用本次读取的控件编号和唯一目标值。');
      }
      const { node, label: name, form, kind, fieldName, id } = observed;
      const destination = form?.action || location.href;
      const item = { node, name, form, destination, scope: formScope(node), kind, fieldName, id };
      if (kind === 'select') {
        const choice = uniqueChoice(observed.choices || [], field.option);
        if (!choice || node.selectedOptions[0] !== observed.selected)
          return refused('请重新核对下拉框及唯一的可见选项。');
        item.choice = choice;
        size += choice.title.length;
      } else if (kind === 'checkbox') {
        if (typeof field.checked !== 'boolean' || node.checked !== observed.checked)
          return refused('请重新核对复选框的目标状态。');
        item.checked = field.checked;
        item.value = observed.value;
      } else {
        if (kind !== 'text' || typeof field.text !== 'string') return refused('目标字段与填写内容不符。');
        item.text = field.text;
        size += field.text.length;
      }
      if (
        size > 20000 ||
        !validField(item) ||
        new URL(destination).origin !== origin ||
        labels.includes(name) ||
        (items.length && items[0].scope !== item.scope) ||
        accounts.some((account) => account.node === node) ||
        [...state.refs.values()].some(
          (ref) => ref.node !== node && formScope(ref.node) === item.scope && ref.kind && ref.label === name
        )
      ) {
        return refused('请检查目标是否可填写、名称唯一且属于同一表单。账号、收件人和敏感字段需手动确认。');
      }
      const previous = items.find((target) => target.node === node || target.name === name);
      if (previous && (previous.node !== node || previous.name !== name))
        return refused('原填写目标或要求已变化。请先核对原表单。');
      if (previous) items[items.indexOf(previous)] = item;
      else items.push(item);
      edits.push(item);
      labels.push(name);
    }
    if (items.length > 12 || !items.every(validField)) return refused('请核对原表单和字段数量。');
    for (const { node, text, kind } of edits) {
      if (kind !== 'text') continue;
      const probe = node.cloneNode(false);
      probe.value = text;
      if (probe.value !== text || (node.maxLength >= 0 && text.length > node.maxLength))
        return refused('有字段的格式或长度不符合输入要求，未执行填写。');
    }
    for (const { node } of edits) {
      if (!exposed(node)) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      if (!exposed(node)) return refused('有字段被遮挡，未执行填写。');
    }
    const context = capture(items[0].node);
    if (
      !context ||
      context.form !== items[0].form ||
      !items.every(({ node }) => context.inputs.some(({ field }) => field === node)) ||
      !sameAccounts(accounts, readAccounts())
    )
      return refused('表单或账号已变化，请重新读取。');
    const proof = crypto.randomUUID();
    const fillId = crypto.randomUUID();
    state.plan = { proof, fillId, context, epoch, edits, items, expires: Date.now() + 5 * 60_000 };
    return { proof, fillId, labels, text: [location.origin, ...accountDetails()].join('\n') };
  }
  if (command.action === 'fill_fields') {
    if (
      !plan ||
      plan.fillId !== command.fillId ||
      plan.proof !== command.proof ||
      plan.epoch !== epoch ||
      plan.expires < Date.now() ||
      command.fields !== undefined
    ) {
      return refused('审批已失效，未执行填写。');
    }
    const { context, items, edits } = plan;
    const unchanged = () =>
      !document.hidden &&
      !isLogin() &&
      state.url === location.href &&
      sameAccounts(accounts, readAccounts()) &&
      items.every(validField) &&
      matches(context, capture(items[0].node));
    const reveal = (node) => {
      if (!exposed(node)) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return exposed(node);
    };
    if (!unchanged() || !edits.every(({ node }) => reveal(node)) || !unchanged())
      return refused('表单、控件或原值已变化，未执行填写。');
    state.batch = {
      id: plan.fillId,
      items,
      others: { ...context, inputs: otherFields(context, items) },
      form: context.form,
      destination: context.destination,
      accounts,
      url: location.href,
      expires: Date.now() + 15 * 60_000
    };
    const interrupted = () => ({
      blocked: true,
      text: '表单在填写中发生变化。请重新读取原表单，逐项核对后只补缺失字段。'
    });
    // A page may requestSubmit() from an input/change listener. A fill
    // approval does not include a native submission, even on that same form.
    let prevented = false;
    const stopSubmission = (event) => {
      if (event.target !== context.form) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      prevented = true;
    };
    if (context.form) window.addEventListener('submit', stopSubmission, true);
    try {
      for (const edit of edits) {
        const { node, text, kind } = edit;
        if (matchesEdit(edit)) continue;
        if (!reveal(node) || !unchanged()) return interrupted();
        const input = context.inputs.find(({ field }) => field === node);
        if (!input) return interrupted();
        if (kind === 'checkbox') {
          // Native activation notifies controlled React checkboxes. It already
          // fires both input and change. Never send a second toggle on failure.
          input.checked = edit.checked;
          node.click();
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (!unchanged() || !matchesEdit(edit)) return interrupted();
          continue;
        }
        if (kind === 'select') {
          input.value = edit.choice.value;
          input.selected = edit.choice.option;
          input.selectedLabel = edit.choice.option.label;
          Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'selectedIndex').set.call(
            node,
            edit.choice.option.index
          );
        } else {
          const prototype =
            node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          input.value = text;
          Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, text);
        }
        if (!matchesEdit(edit)) return interrupted();
        for (const event of ['input', 'change']) {
          node.dispatchEvent(new Event(event, { bubbles: true }));
          // Let framework handlers finish queued control updates before the next edit.
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (!unchanged()) return interrupted();
        }
      }
    } finally {
      if (context.form) window.removeEventListener('submit', stopSubmission, true);
    }
    return {
      text:
        (prevented ? '已拦截网页随填写触发的表单提交。' : '') +
        '已处理填写请求。请重新读取表单逐项核对，暂未点击提交。'
    };
  }
  const observed = state.refs.get(command.ref || '');
  const approval = observed?.approval;
  if (observed) delete observed.approval;
  const node = observed?.node;
  const control = node?.closest('label')?.control || node;
  if (control?.matches('select,input[type=checkbox],input[type=radio]'))
    return refused('请使用明确的字段目标，不可直接点击切换选项。');
  if (
    !node ||
    !visible(node) ||
    node.matches(':disabled') ||
    node.closest('[inert],[aria-disabled=true]') ||
    observed.epoch !== epoch ||
    observed.label !== label(node)
  ) {
    return refused('目标控件已变化。请重新读取网页。');
  }
  if (command.action === 'inspect' && !exposed(node)) {
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }
  if (!exposed(node)) return refused('目标控件已被遮挡或移出可见区域。请重新读取网页。');
  const context = capture(node);
  if (!context) return refused('目标已离开授权站点。');
  const { form, destination } = context;
  if (command.fillId) {
    const checks = verifyFields(command.fillId);
    if (
      !checks?.every(Boolean) ||
      state.batch.form !== form ||
      formScope(node) !== state.batch.items[0].scope ||
      (form && state.batch.destination !== destination)
    ) {
      return refused('当前表单或内容与已核验的填写不符，请重新读取。');
    }
  }
  if (
    command.receipt !== undefined &&
    (!expected ||
      expected.length > 200 ||
      /[\r\n]/.test(command.receipt) ||
      state.pageText.includes(expected) ||
      normalize(document.body.innerText).includes(expected))
  ) {
    return refused('回执文字无效或点击前已在页面出现。未执行点击。');
  }
  if (command.action === 'inspect') {
    const proof = crypto.randomUUID();
    const receiptId = expected ? crypto.randomUUID() : undefined;
    observed.approval = { proof, context, receiptId, expected, fillId: command.fillId };
    const effect =
      node instanceof HTMLAnchorElement
        ? 'navigate'
        : (node.type === 'submit' && form) ||
            /发送|提交|确认下单|发布|\b(?:send|submit|publish|place order)\b/i.test(label(node))
          ? 'submit'
          : 'click';
    return {
      text: [location.origin, label(node), ...accountDetails()].join('\n'),
      proof,
      receiptId,
      effect,
      fillId: command.fillId
    };
  }
  if (
    !approval ||
    command.proof !== approval.proof ||
    approval.receiptId !== command.receiptId ||
    approval.expected !== expected ||
    (command.action === 'click_ref') !== Boolean(expected) ||
    approval.fillId !== command.fillId ||
    !matches(approval.context, context)
  ) {
    return refused('审批与当前表单、目标或操作不匹配。未执行操作。');
  }
  if (
    command.action !== 'click_ref' ||
    (node instanceof HTMLInputElement && ['file', 'password'].includes(node.type))
  ) {
    return refused('该动作不受支持。');
  }
  const dispatched = { id: approval.receiptId, receipt: expected, expires: Date.now() + 15 * 60_000 };
  const url = location.href;
  const redirect =
    accounts.length && destination !== url && (node instanceof HTMLAnchorElement || node.type === 'submit')
      ? { ...dispatched, destination, identities: accountValues() }
      : undefined;
  node.click();
  state.dispatched = { ...dispatched, accounts, url };
  return { text: '点击已发出。请读取站点实际回执后再判断结果。', redirect };
}

// At most one same-origin navigation can carry the action to a new document.
// It must be the approved link/form destination and retain the same identity.
// Never serialize this data to the bridge or to disk.
const redirects = new Map();
// Consume even if Chrome rejects the request before script injection.
const continuations = new Map();
async function perform(grant, command, requestId) {
  const previous = continuations.get(grant.tab);
  continuations.delete(grant.tab);
  try {
    if (
      command.followId !== undefined &&
      (previous?.followId !== command.followId || previous.sessionId !== grant.sessionId)
    )
      return reject('追问已失效，请重新指定查询对象。');
    const epoch = processId + ':' + focusEpoch;
    const tab = await chrome.tabs.get(grant.tab);
    const window = await chrome.windows.getLastFocused();
    if (!tab.active || tab.windowId !== window.id || new URL(tab.url).origin !== grant.origin) {
      return reject('目前活动的标签页已切换或离开授权站点。');
    }
    const advancing = command.action === 'next_page' || command.action === 'scroll_rows';
    const paginating =
      advancing || 'pagination' in command || 'scrollRows' in command || 'advanceId' in command;
    const continuing = paginating && (advancing || 'readId' in command);
    const handle = advancing ? 'advanceId' : 'readId';
    if (
      paginating &&
      (epoch !== processId + ':' + focusEpoch ||
        (continuing &&
          (!previous?.documentId ||
            previous.sessionId !== grant.sessionId ||
            previous.epoch !== epoch ||
            previous.url !== tab.url ||
            !previous[handle] ||
            previous[handle] !== command[handle])))
    )
      return reject('原分页记录已失效，请重新读取。');
    const reading =
      paginating ||
      command.readOnly !== undefined ||
      command.readId !== undefined ||
      command.followId !== undefined;
    const redirect = reading ? undefined : redirects.get(grant.tab);
    const navigation =
      command.action === 'snapshot' &&
      redirect?.sessionId === grant.sessionId &&
      redirect.expires >= Date.now() &&
      redirect.destination === tab.url
        ? redirect
        : null;
    if (
      redirect &&
      (navigation ||
        redirect.expires < Date.now() ||
        redirect.sessionId !== grant.sessionId ||
        redirect.source !== tab.url ||
        command.action !== 'snapshot')
    )
      redirects.delete(grant.tab);
    const inject = async (request) => {
      const [reply] = await chrome.scripting.executeScript({
        target: continuing
          ? { tabId: grant.tab, documentIds: [previous.documentId] }
          : { tabId: grant.tab, frameIds: [0] },
        func: operate,
        args: [request, grant.origin, epoch, navigation, grant.sessionId]
      });
      return reply;
    };
    let reply = await inject(command);
    if (command.action === 'next_page' && reply?.result?.repositionId) {
      const current = await chrome.tabs.get(grant.tab);
      const active = await chrome.windows.getLastFocused();
      const [stored] = Object.values(await chrome.storage.session.get(key(grant.tab)));
      // The desktop may cancel while scroll handlers are running. Check the
      // original pending request again, even when the tab still has a grant.
      const pending = await post('/still-current', grant.token, { ...target(grant), id: requestId });
      if (
        pending.active !== true ||
        stored?.sessionId !== grant.sessionId ||
        !current.active ||
        current.windowId !== active.id ||
        current.windowId !== tab.windowId ||
        current.url !== tab.url ||
        epoch !== processId + ':' + focusEpoch
      )
        return reject('滚动后原标签页已改变，已取消点击。');
      reply = await inject({ action: 'next_page', advanceId: reply.result.repositionId });
    }
    if (reading && epoch !== processId + ':' + focusEpoch) {
      const text = '标签页焦点已改变，请重新读取。';
      return advancing ? { blocked: true, text } : reject(text);
    }
    if (!reply?.result) return { blocked: true, text: '没有读取到授权页面。' };
    const { redirect: next, ...result } = reply.result;
    if (paginating && !result.blocked) {
      const current = await chrome.tabs.get(grant.tab);
      if (
        !current.active ||
        current.url !== tab.url ||
        current.windowId !== tab.windowId ||
        epoch !== processId + ':' + focusEpoch
      )
        return { blocked: true, text: '分页期间授权标签页已变化，请重新读取。' };
      if (!command.readId || result.advanceId) {
        const nextHandle = command.readId ? 'advanceId' : 'readId';
        continuations.set(grant.tab, {
          [nextHandle]: result[nextHandle],
          sessionId: grant.sessionId,
          documentId: reply.documentId,
          url: tab.url,
          epoch
        });
      }
    } else if (command.readId && result.followId && !result.blocked) {
      continuations.set(grant.tab, { followId: result.followId, sessionId: grant.sessionId });
    }
    if (next && command.action === 'click_ref' && next.id === command.receiptId) {
      // A later manual visit to this URL must not revive the approval.
      redirects.set(grant.tab, {
        ...next,
        source: tab.url,
        sessionId: grant.sessionId,
        expires: Date.now() + 15_000
      });
    }
    if (result.receiptId && command.action === 'snapshot') redirects.delete(grant.tab);
    return result;
  } catch {
    return { blocked: true, text: '当前页面无法接管，请回到原标签页核对结果。' };
  }
}

async function poll(grant) {
  const reply = await post('/poll', grant.token, target(grant));
  if (reply.revoked) {
    redirects.delete(grant.tab);
    continuations.delete(grant.tab);
    return chrome.storage.session.remove(key(grant.tab));
  }
  if (!reply.id) return;
  await post('/result', grant.token, {
    ...target(grant),
    id: reply.id,
    ...(await perform(grant, reply.command, reply.id))
  });
}

async function pump() {
  if (pumping) return;
  pumping = true;
  clearTimeout(timer);
  try {
    const grants = Object.values(await chrome.storage.session.get(null));
    await Promise.allSettled(grants.map(poll));
    if (grants.length) timer = setTimeout(() => void pump(), 600);
  } finally {
    pumping = false;
  }
}

chrome.tabs.onActivated.addListener(() => {
  focusEpoch++;
});
chrome.windows.onFocusChanged.addListener((id) => {
  if (id !== chrome.windows.WINDOW_ID_NONE) focusEpoch++;
});
// Returning to a document via history cannot restore an earlier grant to advance.
chrome.tabs.onUpdated.addListener((tab, change) => {
  if ((change.url || change.status === 'loading') && continuations.get(tab)?.documentId)
    continuations.delete(tab);
});
chrome.tabs.onRemoved.addListener((tab) => void revoke(tab));
chrome.alarms.onAlarm.addListener(() => void pump());
void chrome.alarms.create('handoff', { periodInMinutes: 0.5 });

async function revoke(tab) {
  redirects.delete(tab);
  continuations.delete(tab);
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
    if (request.action !== 'grant' || !/^[a-f0-9]{64}$/.test(request.code))
      throw new Error('请输入有效的 PetPilot 配对码。');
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
