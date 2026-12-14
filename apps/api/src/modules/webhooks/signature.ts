export {integrationSignature as webhookSignature} from '../../core/integration-signature';

export const webhookSignatureHeader = 'x-taskcup-signature';

export const nodeWebhookVerifier = `import { createHmac, timingSafeEqual } from 'node:crypto';

export function verify(rawBody, header, secret, now = Date.now() / 1000) {
  const parts = header.split(',');
  const stamp = parts[0]?.match(/^t=(\\d+)$/)?.[1];
  if (!stamp || Math.abs(now - Number(stamp)) > 300) return false;
  const digest = createHmac('sha256', secret).update(stamp + '.').update(rawBody).digest();
  return parts.slice(1).some(part => {
    if (!/^v1=[0-9a-f]{64}$/.test(part)) return false;
    return timingSafeEqual(digest, Buffer.from(part.slice(3), 'hex'));
  });
}`;

export const pythonWebhookVerifier = `import hashlib
import hmac
import re
import time

def verify(raw_body, header, secret, now=None):
    first, *signatures = header.split(',')
    stamp = re.fullmatch(r't=(\\d+)', first)
    if not stamp or abs((time.time() if now is None else now) - int(stamp[1])) > 300:
        return False
    digest = hmac.new(secret.encode(), stamp[1].encode() + b'.' + raw_body, hashlib.sha256).hexdigest()
    return any(re.fullmatch(r'v1=[0-9a-f]{64}', part) and
               hmac.compare_digest(digest, part[3:]) for part in signatures)`;
