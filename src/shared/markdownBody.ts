/** Keep chat rendering and export on the same visible Markdown and table order. */
export function markdownBody(raw: string): { body: string; thinkText: string } {
  const visible: string[] = [];
  const thoughts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const match of raw.matchAll(/<\/?think>/gi)) {
    const tag = match[0];
    if (tag[1] === '/') {
      if (depth === 0) continue;
      depth--;
      if (depth > 0) continue;
      thoughts.push(raw.slice(start, match.index).trim());
    } else {
      depth++;
      if (depth > 1) continue;
      visible.push(raw.slice(start, match.index));
    }
    start = match.index + tag.length;
  }
  if (depth > 0) thoughts.push(raw.slice(start).trim());
  else visible.push(raw.slice(start));

  let body = thoughts.length ? visible.join('').trim() : raw;
  // Preserve the renderer's handling of streamed, unterminated code blocks.
  if ((body.match(/```/g)?.length ?? 0) % 2 === 1) body += '\n```';
  return { body, thinkText: thoughts.join('\n\n') };
}
