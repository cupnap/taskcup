import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, urlCheck} from '../../validation';
import {emailSchema,idSchema,nameSchema,passwordSchema} from '../../common';

const text = (max:number) => z.string().trim().min(1).max(max).refine(v=>!v.includes('\0'));
const credential = z.string().min(1).max(16384).refine(v=>!v.includes('\0'));
const attribute = z.string().regex(/^[a-zA-Z][a-zA-Z0-9;-]{0,79}$/);
const url = z.string().check(urlCheck).max(1024).refine(input=>{
  if (!URL.canParse(input)) return false;
  const parsed = new URL(input);
  return !parsed.username && !parsed.password && !parsed.hash && !parsed.search;
});
const httpsUrl = url.refine(value=>URL.canParse(value) && new URL(value).protocol==='https:');
const ldapConfig = z.object({
  url:url.refine(value=>URL.canParse(value) && new URL(value).protocol==='ldaps:'),bindDn:text(1024),baseDn:text(1024),
  userBaseDn:text(1024).optional(),groupBaseDn:text(1024).optional(),
  vendor:z.enum(['ldap','ad']).default('ldap'),
  mode:z.enum(['read-only','read-write','local-groups']).default('read-only'),
  userFilter:text(1024).optional(),groupFilter:text(1024).optional(),
  userIdAttribute:attribute.optional(),userNameAttribute:attribute.optional(),emailAttribute:attribute.optional(),
  displayNameAttribute:attribute.optional(),groupIdAttribute:attribute.optional(),groupNameAttribute:attribute.optional(),
  memberAttribute:attribute.optional(),nested:z.boolean().default(true),
  kerberosRealm:z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,252}$/).optional(),
  kerberosDomain:z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/).optional(),
}).strict();
const googleConfig = z.object({
  delegatedAdmin:z.string().email().max(254), customer:text(128).default('my_customer'),
  clientEmail:z.string().email().max(254),
  apiUrl:httpsUrl.default('https://admin.googleapis.com'),
  tokenUrl:httpsUrl.default('https://oauth2.googleapis.com/token'),
}).strict();
const crowdConfig = z.object({url:httpsUrl,application:text(128),nested:z.boolean().default(true),
  ssoCookie:z.string().regex(/^[A-Za-z0-9._-]{1,80}$/)
    .refine(value=>!/^(?:(?:__Host|__Secure)-)?taskcup[_-]/i.test(value)).optional()}).strict();
const connectionSettings = z.object({
  name:nameSchema,enabled:z.boolean().default(false),intervalMinutes:taskcupNumber().int().min(5).max(1440).default(60),
  maxDeactivationPercent:taskcupNumber().int().min(0).max(100).default(20),
});
const providers = [
  z.object({provider:z.literal('scim'),config:z.object({}).strict(),serviceAccountId:idSchema}),
  z.object({provider:z.literal('ldap'),config:ldapConfig}),
  z.object({provider:z.literal('google'),config:googleConfig}),
  z.object({provider:z.literal('crowd'),config:crowdConfig}),
] as const;
export const directorySyncSettingsSchema = z.discriminatedUnion('provider',providers);
export const directorySyncSourceInputSchema = z.intersection(connectionSettings,z.discriminatedUnion('provider',[
  providers[0],providers[1].extend({secret:credential.optional()}),providers[2].extend({secret:credential.optional()}),
  providers[3].extend({secret:credential.optional()}),
]));
export const directorySyncSourceSchema = z.intersection(z.intersection(connectionSettings,directorySyncSettingsSchema),
  z.object({id:idSchema,credentialConfigured:z.boolean()}));
export const directorySyncSourcesSchema = z.object({items:z.array(directorySyncSourceSchema),nextCursor:z.string().nullable()});
export const directorySyncChildSchema = z.object({id:idSchema,name:nameSchema,managed:z.boolean()});
export type DirectorySyncSettings = z.infer<typeof directorySyncSettingsSchema>;
export type DirectorySyncSource = z.infer<typeof directorySyncSourceSchema>;

export const directorySyncRunSchema = z.object({
  id:idSchema,sourceId:idSchema,kind:z.enum(['sync','ldap-write']),status:z.enum(['queued','running','succeeded','blocked','failed','cancelled']),
  requestedAt:z.string().check(dateTimeCheck),startedAt:z.string().check(dateTimeCheck).nullable(),finishedAt:z.string().check(dateTimeCheck).nullable(),
  created:taskcupNumber().int().nonnegative(),updated:taskcupNumber().int().nonnegative(),deactivated:taskcupNumber().int().nonnegative(),
  conflicts:taskcupNumber().int().nonnegative(),
  reason:z.string().nullable(),
});
export type DirectorySyncRun = z.infer<typeof directorySyncRunSchema>;

export const directorySyncConflictDecisionSchema = z.discriminatedUnion('resolution',[
  z.object({resolution:z.literal('skip')}).strict(),
  z.object({resolution:z.literal('link'),candidateId:idSchema}).strict(),
]);
export type DirectorySyncConflictDecision = z.infer<typeof directorySyncConflictDecisionSchema>;
export const directorySyncConflictSchema = z.object({
  id:idSchema,kind:z.enum(['user','group']),label:z.string().min(1).max(254),
  candidate:z.object({id:idSchema,name:nameSchema}).nullable(),
  resolution:z.enum(['skip','link']).nullable(),actionable:z.boolean(),
});
export type DirectorySyncConflict = z.infer<typeof directorySyncConflictSchema>;

export const directorySyncResourceSchema = z.object({id:idSchema,name:nameSchema,email:z.string().email().optional(),active:z.boolean().optional()});
const ldapLoginName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/);
export const directorySyncLdapChangeSchema = z.discriminatedUnion('operation',[
  z.object({operation:z.literal('user-create'),username:ldapLoginName,name:nameSchema,surname:nameSchema,email:emailSchema}).strict(),
  z.object({operation:z.literal('group-create'),name:nameSchema,accountName:ldapLoginName.optional(),
    initialMember:z.object({id:idSchema,type:z.enum(['User','Group'])}).strict().optional(),
    gidNumber:taskcupNumber().int().min(1).max(2147483647).optional()}).strict(),
  z.object({operation:z.literal('password-reset'),id:idSchema,password:passwordSchema.refine(value=>!value.includes('\0'))}).strict(),
  z.object({operation:z.literal('user-update'),id:idSchema,name:nameSchema.optional(),email:emailSchema.optional(),
    active:z.boolean().optional()}).strict(),
  z.object({operation:z.literal('group-update'),id:idSchema,name:nameSchema}).strict(),
  z.object({operation:z.literal('group-member'),id:idSchema,memberId:idSchema,memberType:z.enum(['User','Group']),add:z.boolean()}).strict(),
  z.object({operation:z.literal('user-delete'),id:idSchema}).strict(),
  z.object({operation:z.literal('group-delete'),id:idSchema}).strict(),
]).superRefine((change,ctx)=>{
  if (change.operation==='user-update' && change.name===undefined && change.email===undefined && change.active===undefined)
    ctx.addIssue({code:'custom',message:'Supply a user field to update'});
});
