import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

export function signingKey(root: string, purpose: 'context' | 'lifecycle' | 'webhook') {
  return Buffer.from(hkdfSync('sha256', root, '', 'taskcup/plugins/v1/' + purpose, 32));
}

export function verifyContext(token: string, secret: string, key: string, installationId: string,
  now = Math.floor(Date.now() / 1000)): string | null {
  if (typeof token !== 'string' || token.length > 4096 || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) return null;
  const [header, payload, signature] = parts as [string,string,string];
  const digest = createHmac('sha256', signingKey(secret,'context')).update(header + '.' + payload).digest('base64url');
  if (signature.length !== digest.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(digest))) return null;
  try {
    const meta = JSON.parse(Buffer.from(header,'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
    if (meta.alg !== 'HS256' || (meta.typ !== undefined && meta.typ !== 'JWT') ||
      claims.iss !== 'taskcup' || claims.aud !== key || claims.installationId !== installationId ||
      typeof claims.sub !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(claims.sub) ||
      !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat) ||
      claims.iat > now || claims.exp <= now || claims.exp - claims.iat > 300) return null;
    return claims.sub;
  } catch { return null; }
}
