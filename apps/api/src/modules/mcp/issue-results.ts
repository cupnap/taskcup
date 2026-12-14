import {z} from 'zod';
import {taskcupNumber,idSchema,issueAttachmentSchema,issueKeySchema,pageResultSchema} from '@taskcup/shared';
import {commentResponseSchema,issueCreationResultSchema,issueResponseSchema} from '../issues';

const person=z.object({id:idSchema,name:z.string(),active:z.boolean().optional()});
const option=z.object({id:idSchema,name:z.string(),position:taskcupNumber().int(),isDefault:z.boolean()}).passthrough();
const status=option.extend({category:z.enum(['todo','in_progress','done'])});
export const issueRef=z.object({id:idSchema,projectId:idSchema,key:issueKeySchema,title:z.string()});

// Tool results are the REST response contracts, so both channels describe the same fields.
export const issueResult=issueResponseSchema;
export const issueCreationResult=issueCreationResultSchema;
export const transitionsResult=z.array(status.extend({
  screen:z.object({name:z.string(),fields:z.array(z.string()),required:z.array(z.string())}).optional(),
}));
export const commentResult=commentResponseSchema;
export const historyResult=pageResultSchema(z.object({
  id:idSchema,issueId:idSchema,actorId:idSchema,actor:person,field:z.string(),before:z.unknown().optional(),after:z.unknown().optional(),
  display:z.object({labelKey:z.string(),fieldName:z.string().optional(),beforeText:z.string().nullable().optional(),
    afterText:z.string().nullable().optional()}).optional(),createdAt:z.string(),
}));
export const searchResult=pageResultSchema(issueRef.extend({highlight:z.string().nullable()})).extend({count:taskcupNumber().int()});
export const watchResult=z.object({watching:z.boolean(),count:taskcupNumber().int()});
export const attachmentsResult=pageResultSchema(issueAttachmentSchema);

export const conversionResult=z.discriminatedUnion('applied',[
  z.object({applied:z.literal(true),issue:issueResult}),
  z.object({applied:z.literal(false),issueKey:issueKeySchema,currentTypeId:idSchema,typeId:idSchema,parentId:idSchema.nullable()}),
]);
