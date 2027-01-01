import {z} from 'zod';
import {taskcupPipeline, taskcupNumber,dateTimeCheck,urlCheck,idSchema,isMcpNativeClient,nameSchema} from '@taskcup/shared';
import {oauthScopes} from './store';

const distinct = (items:unknown[]) => items.length===new Set(items).size;
const scope = z.enum(oauthScopes);
const scopes = z.array(scope).min(1).max(oauthScopes.length).refine(distinct);
export const mcpScopes=['read','write','project:admin','system:admin','offline_access'];
export const identityScopes=['openid','email','profile'];
// What an MCP client may ask for when it does not say. The person still chooses on the consent screen.
export const defaultClientScopes:z.output<typeof scopes>=['read','write','project:admin'];
// Only these scopes can be delegated before an administrator reviews an ownerless client.
export function unverifiedScopes(requested:string[]) {
  return requested.filter(scope=>scope==='read' || scope==='write' || scope==='offline_access');
}
export const authMethod = z.enum(['client_secret_basic','client_secret_post','none']);

// Persist the original string for byte-exact redirect matching. Parse only to validate the destination.
export const registrationUri = z.string().min(1).max(2048).refine(value=>{
  if (/\s|[\\#*]/u.test(value) || Array.from(value).some(c=>c.charCodeAt(0)<32 || c.charCodeAt(0)===127)
    || !/^[a-z][a-z0-9+.-]*:\/\/[^/]/i.test(value) || !URL.canParse(value)) return false;
  const parsed = new URL(value);
  const authority = value.split('://')[1]?.split(/[/?]/,1)[0];
  return !!authority && !authority.includes('@') && !parsed.username && !parsed.password &&
    (parsed.protocol==='https:' || (parsed.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(parsed.hostname)) ||
      isMcpNativeClient(parsed));
});
export const uri=registrationUri.refine(value=>/^https?:/i.test(value));
export const registrationRedirects=z.array(registrationUri).max(32).refine(distinct);
const redirects = z.array(uri).max(32).refine(distinct);
export const editable = z.object({
  name:nameSchema,redirectUris:redirects,clientUri:uri.nullable(),scopes,distributed:z.boolean(),
});
export const createClient = editable.extend({
  clientUri:uri.nullable().default(null),distributed:z.boolean().default(false),redirectUris:redirects.default([]),
  authMethod:authMethod.default('client_secret_basic'),serviceAccountId:idSchema.nullable().default(null),
}).strict();
export const anonymousClient=createClient.extend({redirectUris:registrationRedirects,clientUri:registrationUri.nullable().default(null)});
export type ClientInput = z.output<typeof createClient>;
export const patchClient = editable.partial().strict().refine(value=>Object.keys(value).length>0);
export const adminPatch = z.object({approved:z.boolean().optional(),enabled:z.boolean().optional(),
  expected:z.object({name:z.string(),redirectUris:z.array(z.string()),scopes:z.array(z.string())}).strict().optional()
    .describe('Content being approved. Required for a client described by a metadata document.'),
}).strict().refine(({approved,enabled})=>approved!==undefined || enabled!==undefined);
export const revokeClientAccess = z.object({expectedEnabled:z.boolean()}).strict();
export const appOutput = editable.extend({
  redirectUris:registrationRedirects,clientUri:registrationUri.nullable(),metadataUrl:z.string().nullable(),id:idSchema,ownerId:idSchema.nullable(),ownerName:nameSchema.nullable(),authMethod,serviceAccountId:idSchema.nullable(),approved:z.boolean(),enabled:z.boolean(),
  grants:taskcupNumber(),issuedTokens:taskcupNumber(),secretConfigured:z.boolean(),dynamicRegistration:z.boolean(),createdAt:z.string().check(dateTimeCheck),lastIssuedAt:z.string().check(dateTimeCheck).nullable(),
});
export type ClientInfo = z.output<typeof appOutput>;
export const issuedApp = appOutput.extend({secret:z.string().optional()});
const domain = z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
export const policy = z.object({approvalRequired:z.boolean(),allowedDomains:z.array(domain).max(256).refine(distinct)}).strict();
export const grantOutput = z.object({id:idSchema,name:nameSchema,userId:idSchema,userName:nameSchema,
  clientId:idSchema,resource:z.string().check(urlCheck),scopes:z.array(scope),createdAt:z.string().check(dateTimeCheck)});

export const registerInput = z.object({
  client_name:nameSchema.describe('Anonymous registrations require visible text with ordinary spaces.').optional(),
  client_uri:registrationUri.optional(),redirect_uris:registrationRedirects,
  token_endpoint_auth_method:authMethod.default('client_secret_basic'),
  scope:z.string().min(1).max(512).describe('Before administrator approval an anonymous client can receive read, write and offline_access.').optional(),
  grant_types:z.array(z.enum(['authorization_code','refresh_token'])).min(1).max(2)
    .refine(distinct).default(['authorization_code']),response_types:z.tuple([z.literal('code')]).default(['code']),
  software_statement:z.string().optional(),
});
// Validate the wire value before nameSchema trims leading and trailing whitespace.
export const visibleClientName=taskcupPipeline(z.string()
  .refine(name=>!/[^\S ]|[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(name)).pipe(nameSchema));
export const anonymousRegisterInput=registerInput.extend({client_name:visibleClientName.optional()});
export const registeredOutput = z.object({
  client_name:nameSchema,client_uri:z.string().optional(),redirect_uris:z.array(z.string()),client_id:idSchema,client_id_issued_at:taskcupNumber(),
  client_secret:z.string().optional(),client_secret_expires_at:taskcupNumber().optional(),token_endpoint_auth_method:authMethod,
  scope:z.string(),grant_types:z.array(z.string()),response_types:z.array(z.string()),
});
export const registrationError = z.object({error:z.enum(['invalid_client_metadata','invalid_redirect_uri','unapproved_software_statement'])});
