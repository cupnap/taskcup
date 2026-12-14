import {restEntityRef} from '../../core/rest-ids';
import {z} from 'zod';
import {taskcupPipeline, taskcupUnion,taskcupRecord,taskcupNumber,
  createIssueSchema, createProjectSchema, idSchema, issueCommentTextSchema, issueDescriptionSchema, issueKeySchema,
  issueCommentVersionSchema, pageSchema, projectKeySchema, richDocumentSchema,
} from '@taskcup/shared';

export const issueReference = taskcupUnion([taskcupPipeline(idSchema.transform(value=>value.toLowerCase())),issueKeySchema]);
const fieldsList = z.array(z.string().min(1).max(128).regex(/^[^\0]*$/)).max(80);
const commaSeparatedFields = z.string().max(4096).regex(/^[^\0]*$/);
const fieldNames = taskcupPipeline(taskcupPipeline(taskcupUnion([commaSeparatedFields,commaSeparatedFields.array().max(80)])
  .transform(value=>(typeof value==='string' ? [value] : value).flatMap(list=>list.split(','))
    .map(field=>field.trim()).filter(Boolean)))
  .pipe(fieldsList));
const expand = z.string().max(1024).regex(/^[\w., -]*$/).optional();
const searchWindow = 10_000;
const integer = taskcupNumber().int().nonnegative().safe();
const paginationInteger = taskcupPipeline(taskcupPipeline(taskcupUnion([integer,z.string().regex(/^\d{1,16}$/)]).transform(Number)).pipe(integer));
const pagination = {
  startAt:taskcupPipeline(paginationInteger.pipe(taskcupNumber().max(searchWindow))).default(0)
    .describe('Zero-based page position within the first 10000 results. Use nextPageToken for later pages.'),
  maxResults:taskcupPipeline(paginationInteger.transform(value=>Math.min(value,100))).default(50)
    .describe('Requested page size. Values above 100 return at most 100 items.'),
  nextPageToken:pageSchema.shape.cursor,
};
const search = z.object({...pagination,jql:z.string().max(8192).regex(/^[^\0]*$/).default(''),expand,
  validateQuery:taskcupUnion([z.boolean(),z.enum(['true','false','strict','warn','none'])]).optional(),
  fieldsByKeys:taskcupUnion([z.boolean(),z.enum(['true','false'])]).optional(),
}).strict();
const onePosition = (page:{startAt:number;nextPageToken?:string})=>!page.startAt || !page.nextPageToken;
const withinWindow = (page:{startAt:number;maxResults:number})=>page.startAt+page.maxResults<=searchWindow;
const windowError = {path:['startAt'],message:'Use a page token for search results beyond 10000'};
export const jiraSearchQuery = search.extend({fields:fieldNames.optional()})
  .refine(onePosition,{path:['nextPageToken']}).refine(withinWindow,windowError);
export const jiraSearchBody = search.extend({fields:fieldsList.optional()})
  .refine(onePosition,{path:['nextPageToken']}).refine(withinWindow,windowError);
export type JiraSearch = z.output<typeof jiraSearchBody>;
export const jiraCommentPage = z.object({...pagination,
  orderBy:z.enum(['created','+created','-created']).optional(),expand,
}).strict().refine(onePosition,{path:['nextPageToken']});
export const jiraIssueQuery = z.object({fields:fieldNames.optional(),expand,
  fieldsByKeys:z.enum(['true','false']).optional(),updateHistory:z.enum(['true','false']).optional(),
}).strict();
export const jiraTransitionQuery = z.object({expand,transitionId:idSchema.optional(),
  skipRemoteOnlyCondition:z.enum(['true','false']).optional(),
  includeUnavailableTransitions:z.enum(['true','false']).optional(),
}).strict();
export const jiraCommentQuery = z.object({expand}).strict();

const named = z.object({id:idSchema,name:z.string()});
const person = z.object({accountId:idSchema,displayName:z.string(),active:z.boolean(),name:z.string().optional(),key:z.string().optional()});
const status = named.extend({statusCategory:z.object({id:taskcupNumber(),key:z.string(),name:z.string(),colorName:z.string()})});
const fieldsShape = z.object({
  summary:z.string(),description:taskcupUnion([z.string(),richDocumentSchema]).nullable(),
  project:z.object({id:idSchema,key:projectKeySchema,name:z.string()}),
  issuetype:named.extend({subtask:z.boolean()}),status,priority:named,resolution:named.nullable(),
  reporter:person,assignee:person.nullable(),parent:z.object({id:idSchema}).nullable(),
  labels:z.array(z.string()),created:z.string(),updated:z.string(),resolutiondate:z.string().nullable(),duedate:z.string().nullable(),
}).partial();
export const jiraIssueResponse = z.object({
  id:restEntityRef,key:issueKeySchema,self:z.string(),fields:fieldsShape,
  names:taskcupRecord(z.string(),z.string()).optional(),schema:taskcupRecord(z.string(),z.object({type:z.string()})).optional(),
});
export const jiraSearchResponse = z.object({
  startAt:taskcupNumber().int().optional(),maxResults:taskcupNumber().int().optional(),total:taskcupNumber().int().optional(),
  issues:jiraIssueResponse.array(),nextPageToken:z.string().optional(),isLast:z.boolean().optional(),
});
export const jiraCreatedResponse = z.object({id:idSchema.optional(),key:issueKeySchema,self:z.string()});
export const jiraTransitionResponse = z.object({transitions:z.object({
  id:idSchema,name:z.string(),to:status,hasScreen:z.boolean(),isAvailable:z.boolean(),
  fields:taskcupRecord(z.string(),z.object({required:z.boolean(),name:z.string(),key:z.string(),operations:z.array(z.string()),schema:z.object({type:z.string()})})).optional(),
}).array()});

const bodyDescription = taskcupUnion([issueDescriptionSchema,richDocumentSchema]).nullable();
const reference = z.object({id:taskcupPipeline(idSchema.transform(id=>id.toLowerCase()))}).strict();
const writeFields = z.object({
  summary:createIssueSchema.shape.title.optional(),description:bodyDescription.optional(),
  issuetype:reference.optional(),priority:reference.optional(),
  assignee:taskcupUnion([reference,z.object({accountId:taskcupPipeline(idSchema.transform(id=>id.toLowerCase()))}).strict()]).nullable().optional(),
  parent:reference.nullable().optional(),labels:createIssueSchema.shape.labels.optional(),duedate:createIssueSchema.shape.dueDate.optional(),
  resolution:reference.nullable().optional(),
}).strict();
export type JiraWriteFields = z.infer<typeof writeFields>;
export const jiraCreateBody = z.object({fields:writeFields.extend({
  summary:createIssueSchema.shape.title,
  project:taskcupUnion([reference,z.object({key:createProjectSchema.shape.key}).strict()]),
}).omit({resolution:true})}).strict();
export const jiraEditBody = z.object({fields:writeFields.omit({resolution:true}).refine(fields=>Object.keys(fields).length>0)}).strict();
export const jiraTransitionBody = z.object({transition:reference,fields:writeFields.optional()}).strict();

export const jiraCommentResponse = z.object({
  self:z.string(),id:idSchema,author:person,updateAuthor:person.optional(),body:taskcupUnion([z.string(),richDocumentSchema]),
  created:z.string(),updated:z.string(),version:issueCommentVersionSchema,
});
export const jiraCommentsResponse = z.object({
  startAt:taskcupNumber().int(),maxResults:taskcupNumber().int(),total:taskcupNumber().int(),
  comments:jiraCommentResponse.array(),nextPageToken:z.string().optional(),
});
export const jiraCommentWriteBody = z.object({body:taskcupUnion([issueCommentTextSchema,richDocumentSchema])}).strict();
export const jiraCommentEditBody = jiraCommentWriteBody.extend({version:issueCommentVersionSchema.optional()});
