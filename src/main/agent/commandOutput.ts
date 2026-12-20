import { redactSecrets } from '../security/securityGuard';

const LIMIT = 12 * 1024;
const MASK = '[REDACTED]';
type Stream = 'stdout' | 'stderr';
type Hidden = 'key' | 'word' | 'line' | '"' | "'" | undefined;

// Match starts, not complete values. Even a single byte of the value may be
// followed by a UI refresh. Prefixes may straddle any two writes.
const FIELD =
  '(?:api[_-]?key|(?:auth|access|refresh|session|id)?[_-]?token|access[_-]?key(?:[_-]?id)?|(?:client[_-]?)?secret(?:[_-]?(?:access[_-]?)?key)?|password|passwd|credential|private[_-]?key|accountkey)';
const START = new RegExp(
  [
    '(?<key>-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----)',
    '(?<header>\\b(?:authorization|(?:set-)?cookie)["\\x27]?\\s*[:=])',
    '(?<field>(?:\\b|[_-])' + FIELD + '["\\x27]?\\s*[:=]|--[\\w-]{0,48}' + FIELD + '\\s+|\\bbearer\\s+)',
    '(?<token>\\b(?:sk-|[sr]k_(?:test|live)_|gh[pousr]_|github_pat_|AKIA|ASIA(?=[A-Z0-9])|AIza|glpat-|xox[baprs]-|npm_(?!config_|package_|lifecycle_|execpath|node_execpath|command)|hf_|ya29\\.))'
  ].join('|'),
  'gi'
);
const KEY_END = /-----END [A-Z0-9 ]{0,48}PRIVATE KEY-----/i;
const WORD_END = /[\s"',;&]/;
const QUOTE_END = { '"': /(?:\\.|[^"\\])*"/y, "'": /(?:\\.|[^'\\])*'/y };

/** Consume a line or a safe prefix, with lookahead across the cut. */
function scrub(text: string, hidden: Hidden, limit = text.length) {
  if (limit < text.length && /[\uD800-\uDBFF]/.test(text[limit - 1])) limit--;
  let offset = 0;
  let safe = '';
  while (offset < limit) {
    if (hidden) {
      if (hidden === 'line') break;
      if (hidden === 'key') {
        const end = KEY_END.exec(text.slice(offset));
        if (!end) break;
        offset += end.index + end[0].length;
      } else if (hidden === 'word') {
        const end = text.slice(offset).search(WORD_END);
        if (end < 0) break;
        offset += end;
      } else {
        const re = QUOTE_END[hidden];
        re.lastIndex = offset;
        if (!re.test(text)) break;
        safe += hidden;
        offset = re.lastIndex;
      }
      hidden = undefined;
      continue;
    }
    START.lastIndex = offset;
    const found = START.exec(text);
    if (!found || found.index >= limit) {
      safe += text.slice(offset, limit);
      offset = limit;
      break;
    }
    safe += text.slice(offset, found.index);
    offset = START.lastIndex;
    if (found.groups?.key) {
      hidden = 'key';
    } else if (found.groups?.header) {
      safe += found[0] + ' ';
      hidden = 'line';
    } else if (found.groups?.field) {
      safe += found[0];
      while (text[offset] === ' ' || text[offset] === '\t') safe += text[offset++];
      const quote = text[offset];
      if (quote === '"' || quote === "'") {
        safe += quote;
        offset++;
        hidden = quote;
      } else {
        hidden = 'word';
      }
      if (text.startsWith('-----BEGIN ', offset)) hidden = 'key';
    } else {
      hidden = 'word';
    }
    safe += MASK;
  }
  if (hidden && offset < limit) {
    // Keep lookahead for a split end marker, escape or delimiter. It cannot be displayed.
    offset = limit;
    if ((hidden === '"' || hidden === "'") && limit < text.length) {
      // Keep an escape immediately before the boundary with its quoted character.
      let start = limit;
      while (start > 0 && text[start - 1] === '\\') start--;
      if ((limit - start) % 2) offset--;
    }
  }
  return { text: redactSecrets(safe), offset, hidden };
}

type Escape = 'text' | 'escape' | 'csi' | 'string' | 'terminator' | 'intermediate';
const CONTROL =
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;

// OSC/DCS payloads (titles, hyperlinks, clipboard data) must never become
// visible, even when the terminator arrives in a later write.
class TerminalDecoder {
  private state: Escape = 'text';

  read(input: string) {
    if (this.state === 'text' && !CONTROL.test(input)) return input;
    let out = '';
    let start = 0;
    for (let i = 0; i < input.length; i++) {
      const ch = input[i];
      if (this.state === 'text' && !CONTROL.test(ch)) continue;
      out += input.slice(start, i);
      start = i + 1;
      if (this.state === 'string' || this.state === 'terminator') {
        if (ch === '\x07' || ch === '\x9c' || (this.state === 'terminator' && ch === '\\'))
          this.state = 'text';
        else this.state = ch === '\x1b' ? 'terminator' : 'string';
      } else if (ch === '\x1b') this.state = 'escape';
      else if (ch === '\x9b' || (this.state === 'escape' && ch === '[')) this.state = 'csi';
      else if ('\x90\x98\x9d\x9e\x9f'.includes(ch) || (this.state === 'escape' && 'PX]^_'.includes(ch)))
        this.state = 'string';
      else if (this.state === 'csi') {
        if (ch >= '@' && ch <= '~') this.state = 'text';
      } else if (this.state === 'escape' || this.state === 'intermediate') {
        this.state = ch >= ' ' && ch <= '/' ? 'intermediate' : 'text';
      }
    }
    return out + input.slice(start);
  }
}

class TerminalLine {
  private decoder = new TerminalDecoder();
  private raw = '';
  private safe = '';
  private hidden: Hidden;
  private overwrite = false;

  constructor(
    private readonly retain: (text: string) => string,
    private readonly commit: (line: string) => void
  ) {}

  private append(value: string) {
    if (!value) return;
    if (this.overwrite) {
      this.hidden = scrub(this.raw, this.hidden).hidden;
      this.reset();
      this.overwrite = false;
    }
    this.raw += value;
    if (this.raw.length > LIMIT * 2) {
      const part = scrub(this.raw, this.hidden, LIMIT);
      this.safe = this.retain(this.safe + part.text);
      this.hidden = part.hidden;
      this.raw = this.raw.slice(part.offset);
    }
  }

  private reset() {
    this.raw = '';
    this.safe = '';
    if (this.hidden === 'word' || this.hidden === 'line') this.hidden = undefined;
  }

  write(chunk: string) {
    if (chunk.length > LIMIT) {
      for (let i = 0; i < chunk.length; i += LIMIT) {
        // A retained substring must not pin an arbitrarily large input buffer.
        const part = Buffer.from(chunk.slice(i, i + LIMIT), 'utf16le').toString('utf16le');
        this.write(part);
      }
      return;
    }
    const value = this.decoder.read(chunk);
    let start = 0;
    for (const boundary of value.matchAll(/[\r\n]/g)) {
      const index = boundary.index;
      this.append(value.slice(start, index));
      start = index + 1;
      this.overwrite = boundary[0] === '\r';
      if (!this.overwrite) {
        const tail = scrub(this.raw, this.hidden);
        this.commit(this.safe + tail.text + '\n');
        this.hidden = tail.hidden;
        this.reset();
      }
    }
    this.append(value.slice(start));
  }

  current() {
    return this.safe + scrub(this.raw, this.hidden).text;
  }
}

/** Per-pipe filter. Mask before an excerpt or UI truncation can separate a key from its prefix. */
export class CommandTextFilter {
  private line?: TerminalLine;
  private pending = '';

  constructor(private readonly emit: (text: string) => void) {
    this.line = new TerminalLine(
      (text) => {
        this.publish(text);
        return '';
      },
      (text) => this.publish(text)
    );
  }

  private publish(text: string) {
    // Bundle completed lines from one pipe read before updating the bounded
    // excerpt. Otherwise each short line copies the entire trailing window.
    this.pending += text;
    if (this.pending.length >= LIMIT) this.flush();
  }

  private flush() {
    if (!this.pending) return;
    const text = this.pending;
    this.pending = '';
    this.emit(text.replace(/[\uD800-\uDFFF]/gu, ''));
  }

  write(chunk: string) {
    this.line?.write(chunk);
    this.flush();
  }

  finish() {
    const line = this.line;
    if (!line) return;
    this.line = undefined;
    this.publish(line.current());
    this.flush();
  }
}

/** Plain text for display only. Never feed a sanitized command back to a shell. */
export function sanitizeCommandText(value: string): string {
  let result = '';
  const filter = new CommandTextFilter((text) => {
    result += text;
  });
  filter.write(value);
  filter.finish();
  return result;
}

/** Keep a bounded display tail, with separate escape and redaction state per pipe. */
export class CommandOutput {
  private history = '';
  private truncated = false;
  private last: Stream = 'stdout';
  private readonly position = { stdout: 0, stderr: 0 };

  private readonly retain = (text: string) => {
    if (text.length <= LIMIT * 2) return text;
    this.truncated = true;
    // Copy so a V8 substring does not pin an entire older chunk.
    return Buffer.from(text.slice(-LIMIT), 'utf16le').toString('utf16le');
  };
  private readonly commit = (line: string) => {
    const next = this.history + line;
    this.history = this.retain(next);
    const dropped = next.length - this.history.length;
    if (dropped) {
      this.position.stdout = Math.max(0, this.position.stdout - dropped);
      this.position.stderr = Math.max(0, this.position.stderr - dropped);
    }
  };
  private readonly pipes = {
    stdout: new TerminalLine(this.retain, this.commit),
    stderr: new TerminalLine(this.retain, this.commit)
  };

  write(chunk: string, stream: Stream) {
    if (!chunk) return;
    this.last = stream;
    this.pipes[stream].write(chunk);
    this.position[stream] = this.history.length;
  }

  snapshot(): { output: string; truncated: boolean } {
    const prior = this.last === 'stdout' ? 'stderr' : 'stdout';
    // Insert the other pipe's unfinished line where it last changed. Appending
    // it after the newest diagnostic could hide the diagnostic after trimming.
    const split = this.position[prior];
    const previous = this.pipes[prior].current();
    const recent = this.history.slice(split) + this.pipes[this.last].current();
    const text = (
      this.history.slice(0, split) +
      previous +
      (previous && recent ? '\n' : '') +
      recent
    ).replace(/[\uD800-\uDFFF]/gu, '');
    const bytes = Buffer.from(text);
    let start = Math.max(0, bytes.length - LIMIT);
    if (start) this.truncated = true;
    while ((bytes[start] & 0xc0) === 0x80) start++;
    return { output: bytes.toString('utf8', start), truncated: this.truncated };
  }
}
