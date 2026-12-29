import {z} from 'zod';
import {taskcupPipeline, urlCheck,idSchema,nameSchema,tokenScopeSchema} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {Transaction} from '../../core';
import {ApiError} from '../../core';
import {outboundUrl} from '../../core/outbound-policy';
import {issuer} from './store';

const origin=taskcupPipeline(z.string().max(2048).refine(v=>{
  try {
    const url=outboundUrl(v);
    return url.protocol==='https:' && (v===url.origin || v===url.origin+'/');
  } catch {return false;}
}).transform(v=>new URL(v).origin));
const scope=z.enum([...tokenScopeSchema.options,'offline_access']);
const scopes=z.array(scope).min(1).max(scope.options.length)
  .refine(items=>new Set(items).size===items.length && items.some(s=>s!=='offline_access'));
const secret=z.string().min(1).max(2048).regex(/^[\x21-\x7e]+$/);
export const peerInput=z.object({name:nameSchema,origin,clientId:idSchema,scopes,secret:secret.optional()}).strict();
export const peerEdit=peerInput.omit({origin:true}).partial().extend({enabled:z.boolean().optional(),secret:secret.nullable().optional()})
  .strict().refine(v=>Object.keys(v).length>0);
export const resource=z.object({id:idSchema,url:z.string().check(urlCheck).max(2048),name:nameSchema,scopes:z.array(z.string().min(1).max(64)).max(16)});
export const peerInfo=z.object({id:idSchema,name:nameSchema,origin:z.string(),clientId:idSchema,scopes,enabled:z.boolean(),
  secretConfigured:z.boolean(),redirectUri:z.string()});
export const linkInfo=peerInfo.pick({id:true,name:true,origin:true,scopes:true}).extend({
  status:z.enum(['disconnected','pending','connected','error']),resources:z.array(resource),
});
export type Peer=z.infer<typeof peerInfo>;
export type Phase='authorize'|'exchange'|'resources'|'connected'|'refresh'|'error'|'revoke';
export type GrantBundle={
  origin:string;clientId:string;scopes:string[];secret?:string;verifier?:string;code?:string;
  access?:string;refresh?:string;granted?:string[];
};
export const callbackUri=()=>issuer()+'/api/oauth/peers/callback';
export const clientSecret=(id:string)=>({namespace:'oauth-peer',reference:id});
export const linkSecret=(id:string)=>({namespace:'oauth-peer-link',reference:id});
export const missingPeer=()=>new ApiError(404,'NOT_FOUND','Peer connection not found');

export const availableTaskcupPeerSql='SELECT id,name,origin FROM oauth_peers WHERE enabled AND deleted_at IS NULL';

export async function schedule(tx:Transaction,linkId:string,phase:Phase) {
  const {rows:[row]}=await tx.client.query<{run_id:string}>(`UPDATE oauth_peer_links SET phase=$2,invalidated=invalidated OR $2='revoke',
    run_id=gen_random_uuid(),attempts=0,state_hash=NULL,state_deadline=NULL WHERE id=$1 RETURNING run_id`,[linkId,phase]);
  if(row) tx.publish({type:'oauth.peer.job',payload:{linkId,runId:row.run_id}});
}

export const peerColumns=`p.id,p.name,p.origin,p.client_id AS "clientId",p.scopes,p.enabled,
  EXISTS(SELECT FROM integration_secrets WHERE namespace='oauth-peer' AND reference=p.id::text) AS "secretConfigured"`;
export async function readPeer(client:PoolClient,id:string,write=false) {
  const {rows:[row]}=await client.query<Peer>(`SELECT ${peerColumns} FROM oauth_peers p WHERE p.id=$1 AND p.deleted_at IS NULL
    FOR ${write?'UPDATE':'SHARE'} OF p`,[id]);
  if(!row)throw missingPeer();
  return {...row,redirectUri:callbackUri()};
}
