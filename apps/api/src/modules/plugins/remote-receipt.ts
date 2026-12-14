import {createHmac,timingSafeEqual} from 'node:crypto';
import {taskcupNumber,idSchema,pluginContextQuerySchema,pluginKeySchema,pluginRemotePermission} from '@taskcup/shared';
import {z} from 'zod';
import type {Database} from '../../core';
import {clusterSigningKey} from '../../core/pagination';

const receipt=z.object({
  actorId:idSchema,sessionId:idSchema,installationId:idSchema,version:z.string().max(64),moduleKey:pluginKeySchema,
  context:pluginContextQuerySchema,permissions:z.array(pluginRemotePermission).max(pluginRemotePermission.options.length),exp:taskcupNumber().int(),
}).strict();
const now=()=>Math.floor(Date.now()/1000);
async function sign(db:Database,payload:string) {
  return createHmac('sha256',await clusterSigningKey(db)).update('taskcup.plugin-remote.v1.').update(payload).digest();
}

export async function issueRemoteReceipt(db:Database,claims:Omit<z.output<typeof receipt>,'exp'>) {
  const payload=Buffer.from(JSON.stringify({...claims,exp:now()+15*60})).toString('base64url');
  return payload+'.'+(await sign(db,payload)).toString('base64url');
}

export async function readRemoteReceipt(db:Database,token:string,installationId:string) {
  const [encoded,signature]=token.split('.') as [string,string];
  const digest=Buffer.from(signature,'base64url');
  if (digest.length!==32 || !timingSafeEqual(digest,await sign(db,encoded))) return;
  let decoded:unknown;
  try { decoded=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8')); } catch { return; }
  const parsed=receipt.safeParse(decoded);
  if (parsed.success && parsed.data.installationId===installationId && parsed.data.exp>now()) return parsed.data;
}
