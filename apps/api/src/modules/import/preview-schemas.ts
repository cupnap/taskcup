import {taskcupPipeline, taskcupUnion,taskcupNumber,
  urlCheck, createIssueSchema, createProjectSchema, createWorklogSchema, customFieldValuesSchema, emailSchema, importNameSchema, issueCommentTextSchema, issueDescriptionSchema, issueKeySchema, roleSchema, worklogEstimateSchema,
} from '@taskcup/shared';
import {z} from 'zod';

export const sourceRef = taskcupUnion([
  z.string().trim().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u), taskcupPipeline(taskcupNumber().int().safe().nonnegative().transform(String)),
]);
export const person = z.object({email:emailSchema, name:importNameSchema}).strict();
const storedText = (value:string) => !/[\0\p{Cs}]/u.test(value);
export function storedFields(value:unknown):boolean {
  if (typeof value==='string') return storedText(value);
  return value == null || typeof value!=='object' || Object.values(value).every(storedFields);
}
export const timestamp = createWorklogSchema.shape.startedAt;
const comment = z.object({body:issueCommentTextSchema, author:sourceRef.optional(), createdAt:timestamp.optional()}).strict();
const worklog = createWorklogSchema.omit({adjustment:true,visibility:true}).extend({author:sourceRef.optional()})
  .refine(entry => (typeof entry.seconds !== 'number' || entry.seconds > 0) && storedText(entry.comment));
const refs = z.array(sourceRef).max(100).optional();
export const link = z.object({from:sourceRef,to:sourceRef,type:importNameSchema}).strict();
const issueLink = z.object({target:sourceRef,type:importNameSchema}).strict();
const attachmentUrl = z.string().max(8192).check(urlCheck).regex(/^https?:\/\//iu).refine(storedText);
export const attachment = taskcupUnion([taskcupPipeline(attachmentUrl.transform(uri => ({uri,name:undefined}))),
  z.object({uri:attachmentUrl,name:importNameSchema.optional()}).strict()]);
export const projectIssue = createIssueSchema.pick({title:true, labels:true, dueDate:true}).extend({
  description:issueDescriptionSchema.optional(), type:sourceRef.optional(), status:sourceRef.optional(),
  priority:sourceRef.optional(), assignee:sourceRef.nullable().optional(), sourceId:sourceRef.optional(), parent:sourceRef.optional(),
  components:refs, versions:refs, fixVersions:refs, sprint:sourceRef.optional(),
  originalEstimate:worklogEstimateSchema.optional(),
  remainingEstimate:worklogEstimateSchema.optional(),
  storyPoints:taskcupNumber().finite().min(0).optional(), customFields:customFieldValuesSchema.refine(storedFields).optional(),
  comments:z.array(comment).max(100).optional(), worklogs:z.array(worklog).max(100).optional(),
  attachments:z.array(attachment).max(100).optional(),
  links:z.array(issueLink).max(100).optional(),
}).strict();
export const systemIssue = projectIssue.extend({
  issueKey:issueKeySchema.optional(), projectKey:createProjectSchema.shape.key, projectName:importNameSchema.optional(),
  reporter:sourceRef.optional(),
}).strict();
const rows = z.array(z.unknown());
export const projectDocument = z.object({issues:rows}).strict();
export const systemDocument = projectDocument.partial().extend({projects:rows.optional(), users:rows.optional(), links:rows.optional()});
export const roleGrant = z.object({user:sourceRef,role:roleSchema}).strict();
export const project = createProjectSchema.omit({leadId:true}).extend({
  name:importNameSchema,description:createProjectSchema.shape.description.refine(storedText),
  issues:rows.optional(), components:rows.optional(), versions:rows.optional(), members:rows.optional(),
}).strict();
export function validImportProjectKey(input:unknown) {
  const parsed = project.safeParse(input);
  return parsed.success ? parsed.data.key : undefined;
}
export const rowObject = z.custom<Record<string,unknown>>(value => typeof value === 'object' && value !== null && !Array.isArray(value));
export type Row = {row:number; value:unknown};
type IssueRow = z.output<typeof systemIssue> | z.output<typeof projectIssue>;
export type ImportItem = {displayRow?:number} & (
  | {row:number;kind:'issue';issue:IssueRow}
  | {row:number;kind:'project';project:z.output<typeof project>}
  | {row:number;kind:'user';person:z.output<typeof person>}
  | {row:number;kind:'role';projectKey:string;grant:z.output<typeof roleGrant>}
  | {row:number;kind:'link';link:z.output<typeof link>}
  | {row:number;kind:'issueLink';link:z.output<typeof issueLink>}
  | {row:number;kind:'attachment';file:z.output<typeof attachment>});
export function entries(input: unknown[] = [],offset=0): Row[] {
  return input.map((value,index) => ({row:offset+index+1,value}));
}
