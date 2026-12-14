import {z} from 'zod';
import {taskcupPipeline, taskcupUnion,taskcupNumber, taskcupCoercedNumber,dateTimeCheck,urlCheck,emailSchema,idSchema,nameSchema} from '@taskcup/shared';
import {ApiError} from '../../core';

export const scimMedia = 'application/scim+json';
export const schemas = {
  user:'urn:ietf:params:scim:schemas:core:2.0:User',
  group:'urn:ietf:params:scim:schemas:core:2.0:Group',
  enterprise:'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
  resource:'urn:ietf:params:scim:schemas:core:2.0:ResourceType',
  config:'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig',
  definition:'urn:ietf:params:scim:schemas:core:2.0:Schema',
  list:'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  patch:'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  search:'urn:ietf:params:scim:api:messages:2.0:SearchRequest',
  error:'urn:ietf:params:scim:api:messages:2.0:Error',
} as const;
export type Resource = 'User'|'Group';
export type Ref = {value:string;type?:Resource};
export const collection = (resource:Resource) => resource==='User'?'Users':'Groups';

export function invalid(scimType:string,detail:string,status=400) {
  return new ApiError(status,'SCIM_'+scimType.toUpperCase(),detail,{scimType});
}

export function read<S extends z.ZodTypeAny>(schema:S,value:unknown,scimType='invalidValue'):z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid(scimType,'The SCIM request contains invalid or missing attributes');
  return parsed.data as z.output<S>;
}

const string = (size:number) => z.string().max(size).refine(value=>!value.includes('\0'));
const optionalProfileText = string(120).nullish();
const profileName = z.object({
  formatted:optionalProfileText,familyName:optionalProfileText,givenName:optionalProfileText,
  middleName:optionalProfileText,honorificPrefix:optionalProfileText,honorificSuffix:optionalProfileText,
});
const enterprise = z.object({
  employeeNumber:optionalProfileText,costCenter:optionalProfileText,organization:optionalProfileText,
  division:optionalProfileText,department:optionalProfileText,
  manager:z.object({value:string(256),displayName:optionalProfileText}).nullish(),
});
const multiValue = z.object({type:string(64).optional(),primary:z.boolean().optional()});
const email = multiValue.extend({value:emailSchema});
const phone = multiValue.extend({value:string(64)});
const uris = z.array(string(256)).max(10);
export const userInput = z.object({
  schemas:uris.optional(),userName:taskcupPipeline(z.string().trim().min(1).pipe(string(254))),
  displayName:nameSchema.nullish(),externalId:string(512).nullish(),active:z.boolean().optional(),
  emails:z.array(email).max(32).nullish(),name:profileName.nullish(),nickName:optionalProfileText,title:optionalProfileText,
  preferredLanguage:optionalProfileText,locale:optionalProfileText,timezone:optionalProfileText,userType:optionalProfileText,
  phoneNumbers:z.array(phone).max(32).nullish(),[schemas.enterprise]:enterprise.nullish(),
});
export const refInput = z.object({value:taskcupPipeline(idSchema.transform(value=>value.toLowerCase())),type:z.enum(['User','Group']).optional()});
export const refs = z.array(refInput).max(10000);
export const groupInput = z.object({
  schemas:uris.optional(),displayName:nameSchema,externalId:string(512).nullish(),members:refs.optional(),
});
const location = z.object({resourceType:z.enum(['User','Group']),created:z.string().check(dateTimeCheck),
  lastModified:z.string().check(dateTimeCheck),location:z.string().check(urlCheck)});
const refOutput = refInput.extend({$ref:z.string().check(urlCheck),display:z.string().optional(),type:z.enum(['User','Group','direct','indirect'])});
export const userOutput = userInput.extend({schemas:uris,id:idSchema,meta:location,groups:z.array(refOutput).optional()});
export const groupOutput = groupInput.extend({schemas:uris,id:idSchema,meta:location,members:z.array(refOutput).optional()});
export const listOutput = <T extends z.ZodTypeAny>(resource:T) => z.object({
  schemas:uris,totalResults:taskcupNumber().int().nonnegative(),itemsPerPage:taskcupNumber().int().nonnegative(),
  startIndex:taskcupNumber().int().positive(),Resources:z.array(resource),
});
export const errorOutput = z.object({schemas:uris,status:z.string(),detail:z.string(),scimType:z.string().optional()});

const selectionText = string(2048).optional();
export const selection = z.object({attributes:selectionText,excludedAttributes:selectionText}).strict();
const integer = taskcupPipeline(taskcupUnion([z.string().regex(/^[+-]?\d{1,10}$/),taskcupNumber().int()]).pipe(
  taskcupCoercedNumber<string|number>().int().min(-2147483648).max(2147483647),
));
export const pageSize = 100;
export const listInput = selection.extend({
  filter:string(4096).optional(),sortBy:string(256).optional(),sortOrder:z.enum(['ascending','descending']).optional(),
  startIndex:integer.optional(),count:integer.optional(),
});
export const searchInput = listInput.extend({schemas:uris});
export const patchInput = z.object({
  schemas:uris.refine(value=>value.includes(schemas.patch)),
  Operations:z.array(z.object({
    op:taskcupPipeline(taskcupPipeline(z.string().transform(value=>value.toLowerCase())).pipe(z.enum(['add','remove','replace']))),
    path:string(2048).optional(),value:z.unknown().optional(),
  }).strict()).min(1).max(100),
}).strict();

export function userData(input:unknown) {
  const draft = read(userInput,input);
  const primary = draft.emails?.filter(item=>item.primary) ?? [];
  if (primary.length>1) throw invalid('invalidValue','Only one email address may be marked primary');
  const email = read(emailSchema,primary[0]?.value ?? draft.emails?.[0]?.value ?? draft.userName);
  const name = draft.displayName ?? draft.name?.formatted ?? [draft.name?.givenName,draft.name?.familyName].filter(Boolean).join(' ');
  const display = read(nameSchema,name?.trim() || draft.userName.slice(0,120));
  const {active,userName,externalId,...profile} = draft;
  delete profile.schemas;
  delete profile.displayName;
  return {email,name:display,active,externalId,profile:{...profile,userName}};
}
