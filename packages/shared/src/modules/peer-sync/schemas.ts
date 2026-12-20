export * from './project';
import {projectSyncPending} from './project';
import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, urlCheck} from '../../validation';
import {idSchema,nameSchema} from '../../common';
import {issueKeySchema} from '../issue/schemas';
import {issueLinkTypeSchema} from '../issue/links';

const siteId=taskcupPipeline(idSchema.transform(id=>id.toLowerCase()));
const siteName=nameSchema.regex(/^[^\u0000-\u001f\u007f\p{Cs}]+$/u);
const jiraBase=taskcupPipeline(z.string().trim().max(1600).superRefine((value,context)=>{
  try {
    const url=new URL(value);
    if (/^https:\/\//i.test(value) && !/[\u0000-\u0020\u007f\\?#]/u.test(value) &&
        !url.username && !url.password && url.href.length<=1600) return;
  } catch { /* The format error below also covers unparsable addresses. */ }
  context.addIssue({code:'custom',message:'Provide the HTTPS site address without credentials, query parameters or fragments'});
}).transform(value=>new URL(value).href.replace(/\/+$/u,'')));
const jiraProvider=z.enum(['jira-cloud','jira-data-center']);
const transferProvider=z.enum(['github','trello','azure-devops','linear','youtrack','monday','redmine','gitlab']);
export const peerPairProviders=['taskcup',...jiraProvider.options] as const;
export const supportsPeerPairs=(provider:string)=>(peerPairProviders as readonly string[]).includes(provider);
// Project transfers from these sources write Taskcup edits back through the source connection itself.
export const sourceWritebackProviders=[...transferProvider.options,'clickup','asana'] as const;
export const supportsProjectWriteback=(provider:string)=>supportsPeerPairs(provider) || (sourceWritebackProviders as readonly string[]).includes(provider);
export const peerFixedSiteBases={clickup:'https://api.clickup.com',asana:'https://app.asana.com'} as const;
const fixedSite=<P extends keyof typeof peerFixedSiteBases>(provider:P)=>z.object({
  provider:z.literal(provider),name:siteName,baseUrl:z.literal(peerFixedSiteBases[provider]).default(peerFixedSiteBases[provider]),
}).strict();
export const peerSiteInputSchema=taskcupUnion([
  z.object({provider:z.literal('taskcup'),name:siteName,oauthPeerId:siteId}).strict(),
  z.object({provider:jiraProvider,name:siteName,baseUrl:jiraBase}).strict(),
  z.object({provider:transferProvider,name:siteName,baseUrl:jiraBase}).strict(),
  fixedSite('clickup'),
  fixedSite('asana'),
]);
const siteVersion=taskcupNumber().int().min(1).max(2147483647);
export const peerSiteEditSchema=z.object({
  version:siteVersion,name:siteName.optional(),enabled:z.boolean().optional(),
}).strict().refine(value=>value.name!==undefined || value.enabled!==undefined);
export const peerSiteRemovalSchema=z.object({pending:projectSyncPending,canForce:z.boolean(),unsentIssues:z.number().int().nonnegative().optional()});
export type PeerSiteRemoval=z.infer<typeof peerSiteRemovalSchema>;
export const peerSiteDeleteSchema=z.object({
  force:z.literal('true').optional(),
  version:taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9][0-9]{0,9}$/).transform(Number)).pipe(siteVersion)),
}).strict();
export const peerSiteSchema=z.object({
  id:idSchema,name:siteName,provider:z.enum([...peerPairProviders,...transferProvider.options,'clickup','asana']),baseUrl:z.string().check(urlCheck),
  enabled:z.boolean(),available:z.boolean(),projectSync:z.boolean().optional(),projectSyncSetup:z.boolean().optional(),version:siteVersion,
});
export const peerSiteOAuthSchema=z.object({id:idSchema,name:nameSchema,origin:z.string().check(urlCheck)});
export const peerSiteLinkSchema=z.object({siteId,remoteKey:issueKeySchema}).strict();

const externalIdentifier=z.string().max(100).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);
const credentialText=z.string().min(1).max(8192).regex(/^[\x21-\x7e]+$/);
const peerSyncCredential=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('token'),token:credentialText,email:z.string().email().max(254).optional(),cloudId:siteId.optional(),
    apiKey:externalIdentifier.optional()}).strict(),
  z.object({kind:z.literal('taskcup-oauth')}).strict(),
  z.object({kind:z.literal('jira-oauth'),clientId:externalIdentifier,clientSecret:credentialText}).strict(),
]);
const mapping=z.array(z.object({localId:siteId,remoteId:externalIdentifier}).strict()).max(200).refine(items=>
  new Set(items.map(item=>item.localId)).size===items.length &&
  new Set(items.map(item=>item.remoteId)).size===items.length,'Each value can only be mapped once');
export const peerSyncCreationSchema=z.object({
  project:externalIdentifier,type:externalIdentifier,tql:z.string().trim().min(1).max(4000).optional(),
}).strict();
export const peerSyncLocalFields=['typeId','assigneeId','parentId','components','fixVersions','affectedVersions',
  'startDate','environment','epicName','epicColor','epicStatus','resolutionId'] as const;
const customFieldKey=taskcupPipeline(z.string().refine(value=>value.startsWith('customFields.') &&
  idSchema.safeParse(value.slice('customFields.'.length)).success,'Choose a Taskcup custom field').transform(value=>
    'customFields.'+value.slice('customFields.'.length).toLowerCase()));
export const peerSyncLocalField=taskcupUnion([z.enum(peerSyncLocalFields),customFieldKey]);
export const peerSyncFieldFormats=['raw','text','id','ids','user'] as const;
const valueIdentity=z.string().trim().min(1).max(160).regex(/^[^\0\p{Cs}\p{Cc}]*$/u);
const valueMappings=z.array(z.object({localId:valueIdentity,remoteId:valueIdentity}).strict()).max(300)
  .refine(items=>new Set(items.map(item=>item.localId)).size===items.length &&
    new Set(items.map(item=>item.remoteId)).size===items.length,'Map each field value once');
export const peerSyncFieldMapping=z.object({
  localField:peerSyncLocalField,remoteField:z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9._]*$/u),
  format:z.enum(peerSyncFieldFormats),values:valueMappings.default([]),
}).strict();
const fieldMappings=z.array(peerSyncFieldMapping).max(50).refine(items=>
  new Set(items.map(item=>item.localField)).size===items.length &&
  new Set(items.map(item=>item.remoteField)).size===items.length &&
  items.every(item=>item.localField!=='parentId' || item.format==='id' && !item.values.length),'Map each field once; parents use paired issues');
const linkMappings=z.array(z.object({
  localType:issueLinkTypeSchema,remoteType:externalIdentifier,inward:z.boolean().default(false),
}).strict()).max(100).refine(items=>new Set(items.map(item=>item.localType)).size===items.length &&
  new Set(items.map(item=>item.remoteType+':'+item.inward)).size===items.length,'Map each link direction once');
const syncSettings=z.object({
  enabled:z.boolean(),syncComments:z.boolean(),syncAttachments:z.boolean(),syncWorklogs:z.boolean().optional(),
  statuses:mapping,priorities:mapping.default([]),
  creation:peerSyncCreationSchema.nullable().optional(),
  remoteProjects:z.array(externalIdentifier).max(100).refine(items=>new Set(items).size===items.length,'List each remote project once').optional(),
  fieldMappings:fieldMappings.optional(),
  linkMappings:linkMappings.optional(),
});
export const peerSyncConfigInput=syncSettings.extend({
  version:taskcupNumber().int().min(0).max(2147483647),actorId:siteId.nullable(),credential:peerSyncCredential.optional(),
}).strict().refine(input=>!input.enabled || input.actorId!==null,{path:['actorId'],message:'Choose a service account'});
export const peerSyncConfig=syncSettings.extend({
  version:siteVersion,actorId:siteId.nullable(),authentication:peerSyncCredential.options[0].shape.kind.or(
    peerSyncCredential.options[1].shape.kind).or(peerSyncCredential.options[2].shape.kind),
  authorization:z.enum(['configured','required','pending']),redirectUri:z.string().check(urlCheck).nullable(),
});
export const peerSyncConfigResult=z.object({configuration:peerSyncConfig.nullable(),redirectUri:z.string().check(urlCheck).nullable()});
const bindingRequest=z.object({
  remoteKey:issueKeySchema.optional(),createRemote:z.literal(true).optional(),
  initial:z.enum(['taskcup','remote','latest']).default('latest'),
}).strict();
const validChoice=({remoteKey,createRemote}:z.infer<typeof bindingRequest>)=>Boolean(remoteKey)!==Boolean(createRemote);
const choiceError={path:['remoteKey'],message:'Choose an existing remote key or create an issue'};
export const peerSyncBindingInput=bindingRequest.extend({issueKey:issueKeySchema}).refine(validChoice,choiceError);
export const peerSyncCardBindingInput=bindingRequest.extend({siteId}).refine(validChoice,choiceError);
export const peerSyncState=z.enum(['pending','synced','remote-unavailable','authorization-required','local-unavailable','failed','field-conflict']);
export const peerSyncBinding=z.object({
  issueKey:issueKeySchema,remoteKey:issueKeySchema.nullable(),initial:z.enum(['taskcup','remote','latest']),
  id:siteId,version:siteVersion,state:peerSyncState,lastSyncedAt:z.string().check(dateTimeCheck).nullable(),
});
export const peerSyncCardBinding=peerSyncBinding.extend({siteId,siteName:siteName,remoteReporter:siteName.optional()});
export type PeerSyncConfig=z.infer<typeof peerSyncConfig>;
export type PeerSyncFieldMapping=z.infer<typeof peerSyncFieldMapping>;
export type PeerSyncLinkMapping=z.infer<typeof linkMappings>[number];
export type PeerSyncConfigResult=z.infer<typeof peerSyncConfigResult>;
export type PeerSyncConfigInput=z.infer<typeof peerSyncConfigInput>;
export type PeerSyncCredential=z.infer<typeof peerSyncCredential>;
export type PeerSyncBinding=z.infer<typeof peerSyncBinding>;
export type PeerSyncCardBinding=z.infer<typeof peerSyncCardBinding>;
export type PeerSyncBindingInput=z.infer<typeof peerSyncBindingInput>;
export type PeerSyncState=z.infer<typeof peerSyncState>;

export type PeerSiteInput=z.infer<typeof peerSiteInputSchema>;
export type PeerSiteEdit=z.infer<typeof peerSiteEditSchema>;
export type PeerSite=z.infer<typeof peerSiteSchema>;
export type PeerSiteOAuth=z.infer<typeof peerSiteOAuthSchema>;
export type PeerSiteLink=z.infer<typeof peerSiteLinkSchema>;
