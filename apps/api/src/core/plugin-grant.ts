import {createHmac,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {taskcupNumber,pluginContextQuerySchema,pluginKeySchema,type Actor,type PluginContextQuery} from '@taskcup/shared';
import type {Database} from './database';
import {ApiError} from './errors';
import {clusterSigningKey} from './pagination';

const payloadSchema=z.object({
  version:z.string().min(1).max(64), moduleKey:pluginKeySchema, context:pluginContextQuerySchema,
  exp:taskcupNumber().int().positive(),
}).strict();
const denied=()=>new ApiError(403,'FORBIDDEN','A current plugin frame grant is required');

// Host grants never leave the host. A remote service receives a separate JWT for its own audience.
async function signature(db:Pick<Database,'pool'>,actor:Actor,installationId:string,encoded:string) {
  const secret=await clusterSigningKey(db);
  return createHmac('sha256',secret)
    .update(JSON.stringify(['taskcup.plugin-bridge.v1',actor.id,actor.sessionId,installationId,encoded]))
    .digest('base64url');
}

export async function issuePluginGrant(db:Database,actor:Actor,installationId:string,moduleKey:string,version:string,context:PluginContextQuery) {
  if (!actor.sessionId || actor.token) throw denied();
  const encoded=Buffer.from(JSON.stringify({moduleKey,version,context,exp:Math.floor(Date.now()/1000)+300})).toString('base64url');
  return encoded+'.'+await signature(db,actor,installationId,encoded);
}

export async function readPluginGrant(db:Pick<Database,'pool'>,actor:Actor,installationId:string,grant:string|undefined) {
  if (!actor.sessionId || actor.token || !grant || grant.length>2048) throw denied();
  const match=/^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(grant);
  if (!match) throw denied();
  const encoded=match[1]!;
  const mac=match[2]!;
  const expected=await signature(db,actor,installationId,encoded);
  if (!timingSafeEqual(Buffer.from(mac),Buffer.from(expected))) throw denied();
  let payload:unknown;
  try { payload=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8')); }
  catch { throw denied(); }
  const result=payloadSchema.safeParse(payload);
  if (!result.success || result.data.exp<=Math.floor(Date.now()/1000)) throw denied();
  return result.data;
}
