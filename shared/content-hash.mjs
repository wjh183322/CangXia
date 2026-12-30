import {createHash} from 'node:crypto';

// Existing command receipts, selection snapshots and archive records rely on
// this exact encoding, including the way undefined array members are joined.
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    const parts = Object.keys(value).sort().filter(k => value[k] !== undefined)
      .map(k => JSON.stringify(k) + ':' + stable(value[k]));
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(value);
}
export const contentHash = value => sha256(stable(value));
