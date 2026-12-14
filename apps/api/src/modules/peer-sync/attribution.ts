import {externalAuthorSchema,idSchema,type ExternalAuthor} from '@taskcup/shared';
import {z} from 'zod';
import type {AccessService,Transaction} from '../../core';
import {admittedAccount} from '../../core/selectable-people';
import type {Config} from './sync-store';

export const peerAuthorSchema=externalAuthorSchema.pick({name:true}).extend({
  identity:z.string().min(1).max(160).optional(),
  email:z.string().email().max(254).optional(),
  login:z.string().min(1).max(160).optional(),
}).strict();
export type PeerAuthor=z.infer<typeof peerAuthorSchema>;

const jiraAuthor=z.object({displayName:z.string(),emailAddress:z.string().optional(),accountId:z.string().optional(),
  name:z.string().optional(),key:z.string().optional(),active:z.boolean().optional()});

export function authorFromJira(raw:unknown) {
  const author=jiraAuthor.safeParse(raw).data;
  if (!author) return;
  const parsedName=externalAuthorSchema.shape.name.safeParse(author.displayName.trim());
  if (!parsedName.success) return;
  return peerAuthorSchema.parse({
    name:parsedName.data,
    identity:z.string().min(1).max(160).safeParse(author.accountId??author.name??author.key).data,
    email:z.string().email().max(254).safeParse(author.emailAddress).data,
    login:z.string().min(1).max(160).safeParse(author.name).data,
  });
}

export async function attributeAuthor(tx:Transaction,access:AccessService,scope:{id:string;projectId:string},
  source:PeerAuthor|undefined,config?:Config):Promise<ExternalAuthor|undefined> {
  if (!source) return;
  const mapped=config?.fieldMappings?.find(field=>field.localField==='assigneeId')?.values.find(value=>
    source.identity!==undefined&&value.remoteId===source.identity)?.localId;
  const result:ExternalAuthor={name:source.name};
  if (!source.email && !source.login && !mapped) return result;
  const {rows}=await tx.client.query<{id:string}>(`
    SELECT u.id FROM users u LEFT JOIN directory_sync_users directory ON directory.user_id=u.id AND directory.removed_at IS NULL
    WHERE ${admittedAccount('u')} AND NOT u.service_account AND (
      u.id=$3 OR ($3::uuid IS NULL AND (lower(u.email)=lower($1) OR lower(directory.profile->>'userName')=lower($2)))
    ) ORDER BY u.id LIMIT 2`,
  [source.email??null,source.login??null,idSchema.safeParse(mapped).data??null]);
  const user=rows.length===1?rows[0]:undefined;
  if (user && await access.can({id:user.id,sessionId:'',sysadmin:false},'issue.view',{issueId:scope.id,projectId:scope.projectId},tx.client,'read'))
    result.userId=user.id;
  return result;
}
