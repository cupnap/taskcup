import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {preciseDateTimeCheck} from '../../validation';
import {idSchema,pageResultSchema,searchPageSchema} from '../../common';
import {customFieldKindSchema,customFieldValuesSchema} from '../customfields/schemas';
import {updateIssueFieldsSchema} from '../issue/schemas';

const issueId=taskcupPipeline(idSchema.transform(id=>id.toLowerCase()));
const status=z.object({statusId:issueId}).strict();
export const ideTransitionFieldQuery=status;
export const ideAssigneeQuery=searchPageSchema.extend({statusId:issueId.optional()}).strict();

export const ideAssigneeSchema=z.object({
  assigneeId:issueId.nullable(),
  expectedAssigneeId:issueId.nullable(),
}).strict();

export const ideAssigneePageSchema=pageResultSchema(z.object({id:issueId,name:z.string()})).extend({
  allowUnassigned:z.boolean(),
});

const field=z.object({
  id:z.string(),
  name:z.string().nullable(),
  kind:taskcupUnion([customFieldKindSchema,z.literal('assignee')]),
  options:z.array(z.object({id:issueId,name:z.string(),parentId:issueId.optional()})),
});

const snapshot={
  expectedStatusId:issueId,
  expectedUpdatedAt:z.string().check(preciseDateTimeCheck(6)),
};

export const ideTransitionFieldsSchema=z.object({...snapshot,fields:z.array(field)});

export const ideTransitionSchema=z.object({
  ...status.shape,...snapshot,
  fields:updateIssueFieldsSchema.pick({
    title:true,description:true,priorityId:true,assigneeId:true,labels:true,dueDate:true,resolutionId:true,
  }).extend({extensions:z.object({customFields:customFieldValuesSchema}).strict().optional()}).strict(),
}).strict();

export type IdeTransitionField=z.infer<typeof field>;
