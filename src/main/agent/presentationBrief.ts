import type { ChatMessage } from '../../shared/types';
import { companionPrompt } from './presentationPdf';
import { speechRequest } from './presentationSpeech';

export const pageMention =
  /(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*(?:页|张(?:幻灯片|PPT)|[- ]?slides?\b)/giu;
export function pageCount(prompt: string) {
  const n = prompt.matchAll(pageMention).next().value?.[1];
  return n ? parseCount(n) : undefined;
}

export function parseCount(n: string) {
  if (/^\d+$/.test(n)) return Number(n);
  const digit = (s: string) => '零一二三四五六七八九'.indexOf(s.replace('两', '二'));
  const [tens, ones] = n.split('十');
  return ones === undefined ? digit(tens) : 10 * (tens ? digit(tens) : 1) + (ones ? digit(ones) : 0);
}

const emptyBrief =
  /^(?:麻烦|请|可以)?(?:你)?(?:给我|帮我|替我)?(?:制作|写|做|创建|起草|生成|准备|设计)(?:一下)?(?:一?[个份套])?(?:[一二两三四五六七八九十\d]{1,3}页的?)?(?:可编辑的?)?(?:PPTX?|演示文稿|幻灯片|PowerPoint)(?:[,，]?(?:共)?[一二两三四五六七八九十\d]{1,3}页)?(?:[,，]?(?:附|带|加|包含)(?:上)?(?:演讲者?|讲者)?(?:备注|讲稿))?(?:吧|谢谢)?[！!。]?$/iu;

// Match a design-only brief only if the rest is still a complete, topic-free
// creation request. Never strip a word from the subject of an actual deck.
function topicFreeRequest(text: string) {
  text = speechRequest(text)?.body ?? text;
  if (emptyBrief.test(text)) return { style: '' };
  const theme =
    /,?(?:请)?(?:采用|使用|配色用|用|要求|走)?((?:白底极简|极简白底|白底|纯白背景|极简|简约|商务蓝|蓝色商务|蓝白配色|暖色调?|暖色系|暖橙|科技|深色)(?:风格|风|配色)?)的?(?=PPTX?|PowerPoint|幻灯片|演示文稿|,|[。!]|$)/iu.exec(
      text
    );
  if (!theme || theme[1] === '科技') return;
  const rest = text.slice(0, theme.index) + text.slice(theme.index + theme[0].length);
  if (emptyBrief.test(rest)) return { style: theme[1] };
}

interface DeckOptions {
  count?: number;
  style?: string;
  notes?: 'script' | 'notes' | 'none';
  pdf?: boolean;
  audience?: string;
}

function compact(value: string) {
  return value.normalize('NFKC').replace(/\s/gu, '');
}

function opening(input: string): DeckOptions | undefined {
  const body = companionPrompt(input);
  const text = compact(body ?? input);
  const whole = topicFreeRequest(text);
  const [head, ...rest] = whole ? [text] : text.split(/[,;。!\n]/u);
  const bare = whole ?? topicFreeRequest(head);
  if (!bare) return;
  const count = pageCount(head);
  if (count !== undefined && (count < 2 || count > 32)) return;
  const base: DeckOptions = {
    count,
    style: bare.style,
    pdf: body !== undefined,
    notes: speechRequest(head) ? 'script' : /备注/u.test(head) ? 'notes' : undefined
  };
  if (!rest.length) return base;
  const complete = briefUpdate(rest.join(','), base);
  if (complete && !complete.detail) return complete.options;
}

// An option must occupy a complete clause. Names in a heading, quoted text
// and the subject itself must never be decoded as settings.
function briefUpdate(input: string, prior: DeckOptions) {
  const options = { ...prior };
  const stripped = companionPrompt(input, true);
  if (stripped !== undefined) options.pdf = true;
  const body = (stripped ?? input).normalize('NFKC').trim();
  const seen = new Set<keyof DeckOptions>();
  if (stripped !== undefined) seen.add('pdf');
  const rest: string[] = [];
  // Quoted phrases include their punctuation, e.g. 《摄影，商务蓝，构图》.
  const parts = body.match(/(?:「[^」]*」|《[^》]*》|“[^”]*”|"[^"]*"|[^,;。!\n「《“"])+/gu) ?? [];
  if (parts.join('').replace(/[,;。!\n]/gu, '') !== body.replace(/[,;。!\n]/gu, '')) return;
  for (const part of parts) {
    const token = compact(part);
    if (!token) continue;
    let key: keyof DeckOptions;
    const style =
      /^(?:风格|配色)?(?:改为|改成|换成|用|采用|使用|选|要|走)?(商务蓝|蓝色商务|蓝白配色|白底极简|极简白底|白底|纯白背景|极简|简约|深色|暖色调?|暖色系|暖橙|科技风)(?:风格|配色|风)?$/u.exec(
        token
      );
    const audience = /^(?:听众|受众|汇报对象|目标听众)(?:是|为|改成|换成|:)([\p{L}\p{N}·-]{2,22})$/u.exec(
      token
    );
    if (
      /^(?:页数)?(?:改为|改成|调整为|改到|做成|做|要|共|总共)?[一二两三四五六七八九十\d]{1,3}页(?:含封面)?$/u.test(
        token
      )
    ) {
      key = 'count';
      options.count = pageCount(token);
      if (!options.count || options.count < 2 || options.count > 32) return;
    } else if (style) {
      key = 'style';
      options.style = style[1];
    } else if (audience) {
      key = 'audience';
      options.audience = audience[1];
    } else if (
      /^(?:只要|仅要|只保留|只用)(?:可编辑的?)?(?:PPTX?|演示文稿)$|^(?:不要|不用|取消|去掉)(?:导出)?PDF(?:版)?$/iu.test(
        token
      )
    ) {
      key = 'pdf';
      options.pdf = false;
    } else if (/^(?:取消|去掉|不用|不要)(?:演讲者?)?(?:讲稿|备注|逐字稿)$/u.test(token)) {
      key = 'notes';
      options.notes = 'none';
    } else if (/^(?:每一?页|逐页)?(?:附|加|包含|带)(?:上)?(?:演讲者?|讲者)?备注$/u.test(token)) {
      key = 'notes';
      options.notes = 'notes';
    } else if (speechRequest(token)?.body === '') {
      key = 'notes';
      options.notes = 'script';
    } else {
      rest.push(part.trim());
      continue;
    }
    if (seen.has(key)) return;
    seen.add(key);
  }
  if (!seen.size) return { options, detail: body };
  return { options, detail: rest.join(',') };
}

function pendingBrief(messages: readonly ChatMessage[]) {
  // Rebuild from contiguous, locally answered user messages. A fresh
  // request starts its own chain even when a previous one was unfinished.
  const changes: string[] = [];
  for (let i = messages.length - 1; i >= 1; i -= 2) {
    const reply = messages[i],
      request = messages[i - 1];
    if (
      reply.role !== 'assistant' ||
      reply.inherited ||
      reply.runStatus !== 'answered' ||
      reply.toolCalls?.length ||
      reply.artifacts?.length ||
      request.role !== 'user' ||
      request.inherited ||
      !reply.presentationTopicFor ||
      reply.presentationTopicFor !== request.id ||
      request.attachments?.length ||
      request.inputContext?.generated ||
      request.content.length > 400
    )
      return;
    let options = opening(request.content);
    if (!options) {
      changes.push(request.content);
      continue;
    }
    for (const change of changes.reverse()) {
      const update = briefUpdate(change, options);
      if (!update || update.detail) return;
      options = update.options;
    }
    return options;
  }
}

function topicQuestion(options: DeckOptions) {
  const known = [
    options.style,
    options.count && options.count + ' 页（含封面）',
    options.audience && '面向' + options.audience,
    options.notes === 'script'
      ? '每页附讲稿'
      : options.notes === 'notes'
        ? '附演讲者备注'
        : options.notes === 'none'
          ? '不附备注'
          : '',
    options.pdf && '同时交付 PPT 和 PDF'
  ].filter(Boolean);
  return {
    question:
      '这份 PPT 想讲什么主题？' +
      (known.length ? '已记下' + known.join('、') + '。' : '回复主题就可以，也可以加上听众和页数。')
  };
}

/** Collect delivery settings locally, leaving the topic for the writing planner. */
export function collectBrief(messages: readonly ChatMessage[], input: string) {
  if (input.length > 400) return;
  const bare = opening(input);
  if (bare) return topicQuestion(bare);
  const pending = pendingBrief(messages);
  if (!pending) return;
  const update = briefUpdate(input, pending);
  if (!update) return;
  const { options, detail } = update;
  if (!detail) return input.trim() && /[\p{L}\p{N}]/u.test(input) ? topicQuestion(options) : undefined;
  return { options, detail };
}
