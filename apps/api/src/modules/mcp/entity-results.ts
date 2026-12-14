import {taskcupNumber,
  urlCheck, boardDetailsSchema,boardSummarySchema,customFieldDefinitionSchema,sprintSchema,customFieldOptionSchema,
  idSchema,workflowSchemeSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {issueOptionsResponse} from '../issues';

export const typesResult=z.object({items:issueOptionsResponse.shape.types});
export const statusesResult=z.object({items:issueOptionsResponse.shape.statuses});
export const fieldResult=customFieldDefinitionSchema.pick({
  name:true,kind:true,description:true,helpText:true,required:true,
}).extend({id:idSchema,options:z.array(customFieldOptionSchema),renderer:z.enum(['rich','plain']).nullable().optional()});

export const boardSummary=boardSummarySchema;
export const boardResult=boardDetailsSchema;
export const sprintResult=sprintSchema;
export const dashboardSummary=z.object({id:idSchema,name:z.string(),columns:taskcupNumber().int(),version:taskcupNumber().int()});
export const workflowResult=z.object({version:taskcupNumber().int(),live:workflowSchemeSchema,draft:workflowSchemeSchema.nullable(),editorUrl:z.string().check(urlCheck)});
