import { verify } from 'node:crypto';

export const maxRevocationBytes = 4 * 1024 * 1024;

// A separate signed message type prevents a license from being used as a list.
export function readRevocations(text: string, publicKey: string): string[] {
  const invalid = new Error('撤销名单无效，请使用 Intovo License Manager 导出的原始文件。');
  if (Buffer.byteLength(text) > maxRevocationBytes) throw invalid;
  const match = /^IR1\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]+)$/.exec(text.trim());
  if (!match) throw invalid;
  const signature = Buffer.from(match[2], 'base64url');
  if (
    signature.toString('base64url') !== match[2] ||
    !verify(null, Buffer.from('IR1.' + match[1]), publicKey, signature)
  )
    throw invalid;
  const ids: unknown = JSON.parse(Buffer.from(match[1], 'base64url').toString());
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    !ids.every((id: unknown) => typeof id === 'string' && /^PP-[A-Z0-9-]{1,96}$/.test(id))
  )
    throw invalid;
  return [...new Set<string>(ids)];
}
