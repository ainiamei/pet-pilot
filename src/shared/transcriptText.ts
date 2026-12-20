/** The common part of browser nodes and the inert parse5 tree used in the main process. */
interface FragmentNode {
  nodeName: string;
  childNodes?: ArrayLike<FragmentNode>;
  className?: unknown;
  attrs?: ReadonlyArray<{ name: string; value: string }>;
  data?: unknown;
  value?: unknown;
}

const blocks = new Set([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'pre',
  'ol',
  'ul',
  'li',
  'blockquote',
  'hr',
  'tr',
  'table'
]);
const containers = new Set([
  'div',
  '#document-fragment',
  'table',
  'tbody',
  'thead',
  'tr',
  'ol',
  'ul',
  'blockquote'
]);

/**
 * Project inert HTML and the live transcript onto the same offsets. Ignore
 * editor chrome and HTML indentation. Preserve literal code and table cells.
 */
export function transcriptText(
  root: FragmentNode,
  onText?: (node: FragmentNode, offset: number) => void
): string {
  let text = '';
  let pendingBreak = false;
  function append(value: string) {
    if (pendingBreak && text && !text.endsWith('\n')) text += '\n';
    pendingBreak = false;
    text += value;
  }
  function visit(node: FragmentNode, parent: string) {
    const tag = node.nodeName.toLowerCase();
    if (tag === '#text') {
      const data = node.data ?? node.value;
      if (typeof data !== 'string' || !data || (containers.has(parent) && !data.trim())) return;
      append(data);
      onText?.(node, text.length - data.length);
      return;
    }
    if (tag === 'br') {
      append('\n');
      return;
    }
    if (tag === 'div') {
      const name = node.className ?? node.attrs?.find((attr) => attr.name === 'class')?.value;
      if (name === 'md-code-top' || name === 'md-table-actions') return;
    }
    const block = blocks.has(tag);
    if (block) pendingBreak = true;
    const children = node.childNodes;
    let cell = 0;
    if (children) {
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (tag === 'tr' && /^(?:th|td)$/i.test(child.nodeName) && cell++ > 0) append('\t');
        visit(child, tag);
      }
    }
    if (block) pendingBreak = true;
  }
  visit(root, '');
  return text;
}
