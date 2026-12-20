export interface ContextMention {
  kind: 'file' | 'diff' | 'skill';
  target: string;
  raw: string;
}

export interface MentionCursor {
  start: number;
  end: number;
  query: string;
}

const PRIVATE_SEGMENT =
  /^(?:\.|node_modules$|library$|appdata$|devices?$|con$|aux$|prn$|nul$|(?:com|lpt)\d$)|(?:^|[-_. ])(?:credentials?|passwords?|secrets?|tokens?|private[-_]?key|id_rsa|id_ed25519)(?:$|[-_. ])/i;
const EXCLUDED_FILE =
  /\.(?:pem|p12|pfx|key|kdbx|jks|env|der|crt|sqlite3?|db|gpg|keystore|zip|rar|7z|tar|gz|xz|bz2|dmg|exe|dll|dylib|so|class|o|wasm|bin|ico|png|jpe?g|webp|heic|gif|tiff?|bmp|mp[34]|wav|mov|avi|mkv|woff2?|otf|ttf|pdf|docx?|xlsx?|pptx?|pages|numbers|keynote)$/i;

export function allowedMentionFile(relative: string) {
  return (
    !!relative &&
    relative.length <= 1024 &&
    !EXCLUDED_FILE.test(relative) &&
    relative
      .split('/')
      .every((part) => !!part && !PRIVATE_SEGMENT.test(part) && !/[:\\\u0000-\u001f\u007f]|[. ]$/u.test(part))
  );
}

const separator = /[\s,，。;；:：!?！？()（）[\]【】<>《》、"'“”‘’\x60]/u;
const leftBoundary = /[\s(（[【,，。:：;；!?！？、]/u;
const bareFile = /^[\p{L}\p{N}_.\-/]+\.[a-z0-9]{1,16}$/iu;

/** Round-trip whitespace, punctuation and literal dollar signs without replacement patterns. */
export function formatMention(kind: ContextMention['kind'], target: string) {
  if (kind === 'diff') return '@diff';
  return (
    '@' + kind + ':' + (separator.test(target) || /[\\@]/.test(target) ? JSON.stringify(target) : target)
  );
}

function startsHere(text: string, at: number) {
  return (
    at === 0 ||
    leftBoundary.test(text[at - 1]) ||
    (/\p{Script=Han}/u.test(text[at - 1]) &&
      /^@(file:|skill:|(?:git-)?diff\b)/i.test(text.slice(at, at + 10)))
  );
}

// Ignore code examples including unterminated fences. Escaped @ signs are literal.
function codeEnd(text: string, start: number) {
  const marker = text[start];
  let end = start + 1;
  while (text[end] === marker) end++;
  if (marker === '~' && end - start < 3) return end;
  const close = text.indexOf(text.slice(start, end), end);
  return close < 0 ? text.length : close + end - start;
}

function quotedEnd(text: string, start: number) {
  for (let i = start + 1; i < text.length && !/[\r\n]/.test(text[i]); i++) {
    if (text[i] === '"') return i + 1;
    if (text[i] === '\\') i++;
  }
  return -1;
}

// An open quote is never interpreted as a shorter unquoted filename.
export function scanMentions(text: string, strict = false): ContextMention[] {
  if (!text.includes('@')) return [];
  const result: ContextMention[] = [];
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\x60' || text[i] === '~') {
      i = codeEnd(text, i);
      continue;
    }
    const at = i++;
    if (text[at] !== '@' || !startsHere(text, at)) continue;
    const prefix = /^(file|skill):/i.exec(text.slice(i, i + 6))?.[1].toLowerCase();
    if (prefix) i += prefix.length + 1;
    let target: string;
    if (prefix && text[i] === '"') {
      const end = quotedEnd(text, i);
      if (end < 0) {
        if (strict) throw new Error('引用缺少结束引号，请从 @ 列表重新选择。');
        break;
      }
      try {
        const value: unknown = JSON.parse(text.slice(i, end));
        target = typeof value === 'string' ? value : '';
      } catch {
        target = '';
      }
      i = end;
    } else {
      const start = i;
      while (i < text.length && !separator.test(text[i])) i++;
      target = text.slice(start, i);
    }
    if (!target || target.length > 1024 || (i < text.length && !separator.test(text[i]))) {
      if (strict && prefix) throw new Error('无法识别引用，请从 @ 列表重新选择完整名称。');
      continue;
    }
    if (
      strict &&
      prefix === 'file' &&
      text[at + 6] !== '"' &&
      (/^[ \t]+[^\s@，。？！,、]+\.[a-z0-9]{1,16}(?=$|[\s,，。？！!?])/iu.test(text.slice(i, i + 1024)) ||
        (/^[a-z]$/i.test(target) && text[i] === ':'))
    ) {
      throw new Error('文件名有歧义，请从 @ 列表选择，或用双引号包住完整路径。');
    }
    const raw = text.slice(at, i);
    if (!prefix && /^(git-)?diff$/i.test(target)) result.push({ raw, kind: 'diff', target: 'workspace' });
    else if (prefix === 'skill') result.push({ raw, kind: 'skill', target });
    else if (prefix === 'file' || bareFile.test(target)) result.push({ raw, kind: 'file', target });
  }
  return result;
}

/** Work at the actual caret. Do not offer completions inside an address or code sample. */
export function mentionAt(text: string, caret: number): MentionCursor | undefined {
  if (caret < 1 || caret > text.length) return;
  const start = text.lastIndexOf('@', caret - 1);
  if (start < 0 || caret - start > 1025) return;
  const left = text[start - 1] ?? '';
  if (!startsHere(text, start) && !/\p{Script=Han}/u.test(left)) return;
  const query = text.slice(start + 1, caret);
  if (/[\s@"'“”‘’，。！？；、,;!?()[\]【】（）\x60]/u.test(query)) return;
  for (let i = 0; i < start; ) {
    if (text[i] === '\x60' || text[i] === '~') {
      i = codeEnd(text, i);
      if (i > start) return;
    } else i++;
  }
  let end = caret;
  while (end < text.length && !separator.test(text[end]) && text[end] !== '@') end++;
  return { start, end, query };
}

export function insertMention(text: string, cursor: MentionCursor, token: string) {
  const before = text.slice(0, cursor.start);
  const after = text.slice(cursor.end);
  const prefix = before + (before && !leftBoundary.test(before.at(-1)!) ? ' ' : '') + token;
  const gap = after && separator.test(after[0]) ? '' : ' ';
  return { text: prefix + gap + after, caret: prefix.length + gap.length + (/^[ \t]/.test(after) ? 1 : 0) };
}

/** Main-process receipt. Neither the server nor the draft supplies the fingerprint. */
export interface MentionPin {
  digest: string;
  tokens: string[];
}

export function validMentionPin(value: unknown): value is MentionPin {
  return (
    !!value &&
    typeof value === 'object' &&
    'digest' in value &&
    typeof value.digest === 'string' &&
    /^[0-9a-f]{64}$/.test(value.digest) &&
    'tokens' in value &&
    Array.isArray(value.tokens) &&
    value.tokens.length > 0 &&
    value.tokens.length <= 8 &&
    value.tokens.every((token: unknown) => typeof token === 'string' && token.length <= 4096)
  );
}

export function mentionsIn(prompt: string) {
  return scanMentions(prompt).length > 0;
}
