import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const pendingSecret = 'mfa-totp-pending';

export function totpSecret() {
  // 160 bits as unpadded Base32, the format used by authenticator apps.
  let bits = '';
  for (const octet of randomBytes(20)) bits += octet.toString(2).padStart(8,'0');
  return bits.match(/.{5}/g)!.map(group => alphabet[Number.parseInt(group,2)]!).join('');
}

export function totpReference(reference: string, pending = false) {
  return {namespace: pending ? pendingSecret : 'mfa-totp', reference};
}

export function provisioningUri(email: string, secret: string) {
  const uri = new URL('otpauth://totp/Taskcup:' + encodeURIComponent(email));
  uri.search = new URLSearchParams({secret, issuer:'Taskcup', algorithm:'SHA1', digits:'6', period:'30'}).toString();
  return uri.toString();
}

export function totpStep(secret: string, code: string, lastStep = -1) {
  if (!/^[0-9]{6}$/.test(code)) return undefined;
  let bits = '';
  for (const char of secret) bits += alphabet.indexOf(char).toString(2).padStart(5,'0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map(octet => Number.parseInt(octet,2)));
  const current = Math.floor(Date.now()/30000);
  const expected = Buffer.from(code);
  const counter = Buffer.alloc(8);
  // Prefer the current step to an adjacent step in the event of a code collision.
  for (const step of [current, current-1, current+1]) {
    if (step <= lastStep) continue;
    counter.writeBigUInt64BE(BigInt(step));
    const hmac = createHmac('sha1',key).update(counter).digest();
    const offset = hmac.at(-1)! & 15;
    const digits = String((hmac.readUInt32BE(offset) & 0x7fff_ffff) % 1000000).padStart(6,'0');
    if (timingSafeEqual(expected, Buffer.from(digits))) return step;
  }
  return undefined;
}

export function recoveryCodes() {
  const codes = new Set<string>();
  while (codes.size < 10) codes.add(randomBytes(8).toString('hex').match(/.{4}/g)!.join('-'));
  return [...codes];
}
