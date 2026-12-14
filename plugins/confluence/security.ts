import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import {pluginSigningKey} from '../../apps/api/src/core/plugin-signing.ts';

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const apiToken = /^trk_[A-Za-z0-9_-]{43}$/;
export const material = /^[A-Za-z0-9_-]{43}$/;
export const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
export const record = (raw:unknown) => raw && typeof raw==='object' && !Array.isArray(raw)
  ? raw as Record<string,unknown>: {};
export const matches = (value: unknown, rule: RegExp): value is string => typeof value==='string' && rule.test(value);

export type Context = {
  installationId:string; sub:string; projectId:string; issueId?:string;
  slot:'issue.panel'|'issue.related'|'project.tab'|'project.pages'; permissions:string[]; receipt?:string;
};

export function unsign(token: string, secret: string, operation: string): Context | null {
  if (token.length>8192) return null;
  const [header,payload,mac,...rest]=token.split('.');
  if (!header || !payload || !matches(mac,material) || rest.length) return null;
  const expected=createHmac('sha256',pluginSigningKey(secret,'context')).update(header+'.'+payload).digest();
  const actual=Buffer.from(mac,'base64url');
  if (expected.length!==actual.length || !timingSafeEqual(actual,expected)) return null;
  try {
    const meta=record(JSON.parse(Buffer.from(header,'base64url').toString('utf8')));
    const value=record(JSON.parse(Buffer.from(payload,'base64url').toString('utf8')));
    const now=Math.floor(Date.now()/1000);
    const {iat,exp,iss,aud,installationId,sub,projectId,issueId,slot,permissions,receipt}=value;
    if (meta.alg!=='HS256' || iss!=='taskcup' || aud!=='confluence' || value.kind!=='bridge' || value.operation!==operation
      || !matches(installationId,uuid) || !matches(projectId,uuid) || !matches(sub,uuid) || !Array.isArray(permissions)
      || !permissions.every(permission=>typeof permission==='string')
      || !Number.isSafeInteger(iat) || typeof iat!=='number' || iat>now+2
      || !Number.isSafeInteger(exp) || typeof exp!=='number' || exp<=now || exp-iat>30
      || (receipt!==undefined && (typeof receipt!=='string' || !receipt.length || receipt.length>4096))
      || !(((slot==='issue.panel' || slot==='issue.related') && matches(issueId,uuid)) || ((slot==='project.tab' || slot==='project.pages') && issueId===undefined))) return null;
    return {installationId,sub,projectId,issueId:issueId as string|undefined,slot,permissions,receipt};
  } catch { return null; }
}

// This value is only an unverified hint to select an encrypted installation key.
export function candidateInstallation(token: string) {
  if (token.length>8192) return null;
  try {
    const encoded=token.split('.')[1] ?? '';
    const hint=record(JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'))).installationId;
    return matches(hint,uuid)?hint:null;
  } catch { return null; }
}

export function lifecycleSignature(raw: Buffer, signature: string, secret: string) {
  const [timestamp,...macs]=signature.split(',');
  const stamp=/^t=(\d{1,12})$/.exec(timestamp??'')?.[1];
  if (!stamp || Math.abs(Date.now()/1000-Number(stamp))>300) return false;
  const expected=createHmac('sha256',pluginSigningKey(secret,'lifecycle')).update(stamp+'.').update(raw).digest();
  return macs.some(mac=>/^v1=[a-f0-9]{64}$/.test(mac) && timingSafeEqual(Buffer.from(mac.slice(3),'hex'),expected));
}
