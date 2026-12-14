import { createHmac, timingSafeEqual } from 'node:crypto';
import { idSchema } from '@taskcup/shared';

export const mailMessageDomain = 'taskcup.invalid';
export const messageId = (id: string) => '<taskcup.' + id + '@' + mailMessageDomain + '>';
const messagePattern = /^<?taskcup\.([a-f0-9-]{36})@taskcup\.invalid>?$/i;

export function deliveryId(reference: string) {
  const id = messagePattern.exec(reference)?.[1]?.toLowerCase();
  return id && idSchema.safeParse(id).success ? id : null;
}

const compact = (id: string) => Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url');
type MailTokenPurpose = 'reply'|'unsubscribe'|'unsubscribe-notice';
function signature(encodedId: string, purpose: MailTokenPurpose, key: string) {
  return createHmac('sha256', Buffer.from(key, 'base64url'))
    .update('taskcup-mail:' + purpose + ':' + encodedId).digest().subarray(0, 16).toString('base64url');
}

export function mailToken(id: string, purpose: MailTokenPurpose, key: string) {
  const encoded = compact(id);
  return encoded + '.' + signature(encoded, purpose, key);
}

export function verifyMailToken(input: string, purpose: MailTokenPurpose, key: string | null) {
  const match = /^([\w-]{22})\.([\w-]{22})$/.exec(input);
  if (!match || !key) return null;
  const encoded = match[1]!;
  const mac = match[2]!;
  if (!timingSafeEqual(Buffer.from(signature(encoded, purpose, key)), Buffer.from(mac))) return null;
  const hex = Buffer.from(encoded, 'base64url').toString('hex');
  const uuid = [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
  return idSchema.safeParse(uuid).success ? uuid : null;
}

export function replyMailbox(address: string, delivery: string, key: string | null) {
  if (!key) return address;
  const separator = address.lastIndexOf('@');
  const local = address.slice(0, separator);
  const tagged = local + '+' + mailToken(delivery, 'reply', key);
  return tagged.length <= 64 ? tagged + address.slice(separator) : address;
}
