import {createHmac,timingSafeEqual} from 'node:crypto';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {ApiError,type Database} from '../../core';
import {outboundUrl} from '../../core/outbound-policy';
import {clusterSigningKey} from '../../core/pagination';
import {siteBaseUrl} from '../../core/site-settings';

export const maxAutomationChainDepth=10;
export const automationChainHeader='X-Taskcup-Automation-Chain';
export const webhookTokenHeader='X-Automation-Webhook-Token';
const chainProof=/^(1\.(\d|10)\.([1-9]\d{0,11})\.[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\.([A-Za-z0-9_-]{43})$/;
const proofTtlSeconds=86400;
export const automationChainHeaderSchema=z.string().regex(chainProof).optional()
  .describe('Signed Taskcup automation chain proof to preserve when relaying a request');
type Connection=Pick<PoolClient,'query'>;
const now=()=>Math.floor(Date.now()/1000);
const mac=(key:string,value:string)=>createHmac('sha256',key).update('taskcup.automation-webhook\0').update(value).digest('base64url');
const invalid=()=>new ApiError(400,'INVALID_INPUT','Invalid automation chain proof');

export async function issueAutomationChain(db:Database,dbClient:Connection,deliveryId:string,depth:number) {
  const proof='1.'+depth+'.'+(now()+proofTtlSeconds)+'.'+deliveryId;
  return proof+'.'+mac(await clusterSigningKey(db,dbClient),proof);
}

export async function automationChainDepth(db:Database,raw:string|undefined) {
  if (raw===undefined) return 0;
  const match=chainProof.exec(raw);
  if (!match || Number(match[3])<=now()) throw invalid();
  const [,proof,depth,,signature]=match;
  if (!timingSafeEqual(Buffer.from(signature!),Buffer.from(mac(await clusterSigningKey(db),proof!)))) throw invalid();
  return Number(depth)+1;
}

export async function requireExternalAutomationWebhook(dbClient:Connection,raw:string) {
  const url=outboundUrl(raw);
  let pathname:string;
  try {pathname=decodeURIComponent(url.pathname);} catch {return;}
  if (!/^\/(?:api\/)?automation\/webhook(?:\/|$)/i.test(pathname)) return;
  if (url.origin===new URL(process.env.APP_ORIGIN??'http://localhost:5173').origin ||
      url.origin===await siteBaseUrl(dbClient))
    throw new ApiError(400,'INVALID_INPUT','An automation request cannot target this site’s incoming automation webhook');
}
