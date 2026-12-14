import {createHmac} from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function otp(secret: string, skew = 0) {
  const bits = Array.from(secret).map(c => alphabet.indexOf(c).toString(2).padStart(5,'0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map(octet => Number.parseInt(octet,2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)+skew));
  const hmac = createHmac('sha1',key).update(counter).digest();
  const offset = hmac.at(-1)! & 15;
  return ((hmac.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6,'0');
}
