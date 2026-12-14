import { taskcupUnion, taskcupRecord, taskcupNumber, offsetDateTimeCheck, commentVisibilitySchema, customFieldContextSchema, customFieldDefinitionSchema, customFieldKindSchema, customFieldOptionSchema, idSchema, issueKeySchema,
  notificationRecipientSchema, notificationRecipientsFor, notificationRuleKindSchema, type NotificationKind, permissionPrincipalSchema, projectKeySchema, siteProjectArchiveIssueSchema,
  siteProjectStreamRecordSchema } from '@taskcup/shared';
import { z } from 'zod';

const number = taskcupNumber().int().min(1).max(2147483647);
const optionalNumber = number.nullable();
const date = z.string().date().refine(value=>!value.startsWith('0000'));
const timestamp = z.string().check(offsetDateTimeCheck);
const email = z.string().max(320).email();
const personRef = taskcupUnion([idSchema,email]);
const name = z.string().trim().min(1).max(255);
const text = z.string().max(20000);
const principal = permissionPrincipalSchema;
const notificationRules = taskcupRecord(notificationRuleKindSchema,z.array(notificationRecipientSchema).max(1000).nullable())
  .superRefine((rules,context)=>{
    for (const [kind, recipients] of Object.entries(rules)) {
      const allowed = notificationRecipientsFor(kind.startsWith('custom:') ? 'customEvent' : kind as NotificationKind);
      if (recipients?.some(value=>!allowed.some(type=>type===value.split(':')[0])))
        context.addIssue({code:'custom',path:[kind],message:'Invalid recipients for this event'});
    }
  });
const author = {author:personRef.nullable(),created_at:timestamp};
const identity = {id:idSchema,name};
const json = z.unknown().refine(value=>value!==undefined);

const schemas = {
  issue:siteProjectArchiveIssueSchema.extend({
    author:personRef.nullable(),assignee:personRef.nullable(),securityLevelId:idSchema.nullable(),created_at:timestamp,updated_at:timestamp,
    resolution_id:idSchema.nullable().optional(),
    resolved_at:timestamp.nullable(),board_sprint_id:idSchema.nullable(),
    board_rank_override:z.string().regex(/^[0-9a-f]{23}[13579bdf]$/).nullable(),
    story_points:taskcupNumber().nonnegative().nullable(),
  }),
  securityLevel:z.object({...identity,principals:z.array(principal).max(200)}),
  component:z.object({...identity,description:text,archived:z.boolean(),lead:personRef.nullable(),
    default_assignee:z.enum(['projectDefault','projectLead','componentLead','unassigned'])}),
  version:z.object({...identity,description:text,start_date:date.nullable(),release_date:date.nullable(),
    released:z.boolean(),archived:z.boolean(),position:number}),
  sprint:z.object({...identity,board:name,goal:text,status:z.enum(['planned','active','completed']),
    start_date:date.nullable(),end_date:date.nullable(),started_at:timestamp.nullable(),completed_at:timestamp.nullable(),created_at:timestamp}),
  permissionScheme:z.object({name,rules:taskcupRecord(z.string().max(120),z.array(principal).max(200))}),
  notificationScheme:z.object({name,rules:notificationRules,overrides:notificationRules}),
  comment:z.object({issue:number,id:idSchema,...author,body:text,edited_at:timestamp.nullable(),visibility:commentVisibilitySchema.optional()}),
  worklog:z.object({issue:number,id:idSchema,...author,seconds:number,started_at:timestamp,comment:text,restriction:principal.nullable(),updated_at:timestamp}),
  estimate:z.object({issue:number,original_seconds:taskcupNumber().int().nonnegative().max(2147483647).nullable(),
    remaining_seconds:taskcupNumber().int().nonnegative().max(2147483647).nullable()}),
  fieldDefinition:customFieldDefinitionSchema.pick({name:true,kind:true,renderer:true,description:true}).extend({
    id:idSchema,renderer:customFieldDefinitionSchema.shape.renderer.nullable(),options:z.array(customFieldOptionSchema).max(300),
    typeIds:z.array(idSchema).max(200).nullable().optional(),
  }),
  fieldContext:customFieldContextSchema.pick({name:true,defaultValue:true}).extend({
    field:idSchema,typeIds:z.array(idSchema).max(200),options:z.array(customFieldOptionSchema).max(300),
  }),
  fieldValue:z.object({issue:number,field:idSchema,name,kind:customFieldKindSchema,value:json,text_value:text.nullable(),
    number_value:taskcupNumber().nullable(),date_value:date.nullable(),time_value:timestamp.nullable(),user_email:personRef.nullable(),
    list_value:z.array(z.string().max(512)).max(1000).nullable()}),
  componentLink:z.object({issue:number,component:idSchema}),
  versionLink:z.object({issue:number,version:idSchema,field:z.enum(['fixVersions','affectedVersions'])}),
  link:z.object({issue:number,target:number,name,is_symmetric:z.boolean(),
    externalKey:issueKeySchema.nullable().optional(),incoming:z.boolean().optional()}),
  history:z.object({issue:number,id:idSchema,...author,before:json,after:json,
    field:taskcupUnion([
      z.enum(['title','description','descriptionVersion','labels','dueDate','storyPoints','statusId','typeId','priorityId',
        'securityLevelId','resolvedAt','worklog.original','worklog.remaining','assigneeId','components','resolutionId']),
      z.string().regex(/^customFields\.[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i),
    ]),
    restriction:principal.nullable()}),
  attachment:z.object({issue:number,...identity,...author,size:number.or(z.literal(0))}),
  attachmentChunk:z.object({id:idSchema,offset:optionalNumber.or(z.literal(0)),bytes:z.string().max(65536)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)}),
  principal:z.object({token:principal,name}),
  user:z.object({...identity,email:email.nullable()}),
  resolution:z.object(identity),
  watcher:z.object({issue:number,user:idSchema}),
  vote:z.object({issue:number,user:idSchema}),
  projectReference:z.object({...identity,key:projectKeySchema}),
} satisfies Record<z.infer<typeof siteProjectStreamRecordSchema>['kind'],z.ZodType>;

export function validProjectArchiveText(value:unknown) {
  const pending:{value:unknown;depth:number}[] = [{value,depth:0}];
  while (pending.length) {
    const {value:item,depth} = pending.pop()!;
    if (depth>64) return false;
    if (typeof item==='string' && /[\0\p{Cs}]/u.test(item)) return false;
    if (item && typeof item==='object') {
      for (const [key,child] of Object.entries(item)) {
        if (/[\0\p{Cs}]/u.test(key)) return false;
        pending.push({value:child,depth:depth+1});
      }
    }
  }
  return true;
}

export const checkedProjectStreamRecordSchema = siteProjectStreamRecordSchema.superRefine(({kind,data},ctx)=>{
  const result = schemas[kind].strict().safeParse(data);
  if (!result.success) ctx.addIssue({code:'custom',path:['data'],message:'Invalid fields for '+kind});
  if (kind==='link' && (data.incoming && !data.externalKey ||
      typeof data.externalKey==='string' && Number(data.externalKey.split('-')[1])!==data.target))
    ctx.addIssue({code:'custom',path:['data'],message:'Invalid linked issue reference'});
  if (!validProjectArchiveText(data))
    ctx.addIssue({code:'custom',path:['data'],message:'Invalid archive text or nesting'});
});
