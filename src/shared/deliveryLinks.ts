export interface DeliveryLink {
  path: string;
  action: 'preview' | 'locate' | 'ambiguous';
}

const documentName = /\.(?:pdf|docx?|pptx?|xlsx?|csv|tsv|txt|md|png|jpe?g|webp|svg|zip|dwg|dxf|html?)$/i;

function decode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function canonical(value: string) {
  return value
    .replace(/\\/g, '/')
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, '')
    .replace(/^\/(?=[A-Za-z]:\/)/, '')
    .replace(/^\.\//, '')
    .normalize('NFC');
}

export function deliveryLinks(files: readonly string[]) {
  const unique = [...new Set(files.filter((file) => file && file.length <= 8192))];
  const byPath = new Map(unique.map((file) => [canonical(file), file]));
  const byName = new Map<string, string | null>();
  for (const file of unique) {
    const name = canonical(file).split('/').pop();
    if (name) byName.set(name, byName.has(name) ? null : file);
  }
  function match(value: string, href = false): DeliveryLink | undefined {
    if (!value || value.length > 8192) return;
    const key = canonical(href ? decode(value) : value);
    const exact = byPath.get(key);
    if (exact) return { path: exact, action: 'preview' };
    if (/^(?![a-z]:\/)[a-z][a-z0-9+.-]*:/i.test(key) && !/^sandbox:\/mnt\/data\//.test(key)) return;
    const name = key.split('/').pop() ?? '';
    const found = byName.get(name);
    if (found === null) return { path: name, action: 'ambiguous' };
    if (
      found &&
      (!key.includes('/') ||
        key.startsWith('sandbox:/mnt/data/') ||
        key.startsWith('/mnt/data/') ||
        canonical(found).endsWith('/' + key))
    )
      return { path: found, action: 'preview' };
    if (documentName.test(name) && !key.startsWith('//') && !/[\u0000-\u001f]/.test(key))
      return {
        path: key.startsWith('sandbox:/mnt/data/') || key.startsWith('/mnt/data/') ? name : key,
        action: 'locate'
      };
  }
  // Only tokenize plain text nodes, never code blocks, HTML, or existing links.
  const names = [...new Set([...unique, ...unique.map((file) => file.split(/[\\/]/).pop() ?? '')])]
    .filter((name) => name.length > 0 && name.length <= 1024)
    .sort((a, b) => b.length - a.length)
    .slice(0, 128);
  const escaped = names.map((name) => name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
  const pattern = new RegExp(
    '(?:' +
      [...escaped, '(?<![\\p{L}\\p{N}_./\\\\-])[\\p{L}\\p{N}_.\\-\\\\/]{1,255}\\.[a-zA-Z]{2,5}'].join('|') +
      ')(?![a-zA-Z0-9_./\\\\-])',
    'gu'
  );
  return { match, pattern };
}
