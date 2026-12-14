import {createHash} from 'node:crypto';

// A replay of the same source and part maps to the same row, so writes stay idempotent.
export function stableId(...parts:string[]) {
  const hex = createHash('sha256').update(parts.join('\0')).digest('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20,32)].join('-');
}
