import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';
import {updateIssueFieldsSchema} from '../issue/schemas';

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const childMapping = updateIssueFieldsSchema.pick({
  typeId:true, statusId:true, priorityId:true, assigneeId:true, extensions:true,
});
export const issueOpsMoveSchema = childMapping.extend({
  projectId:id,
  typeId:id,
  parentId:id.nullable().optional(),
  securityLevelId:id.nullable().optional(),
  subtasks:taskcupRecord(id,childMapping).refine(subtasks => Object.keys(subtasks).length<=1000).optional(),
});
export type IssueOpsMove = z.infer<typeof issueOpsMoveSchema>;
export type IssueOpsChildMapping = z.infer<typeof childMapping>;

const option = z.object({id:idSchema, name:z.string(), position:taskcupNumber(), isDefault:z.boolean()});
const status = option.extend({
  category:z.enum(['todo','in_progress','done']),
  color:z.string().optional(),
});
export const issueOpsPlacementQuerySchema = z.object({typeId:id}).strict();
export const issueOpsPlacementSchema = z.object({
  statuses:z.array(status), initialStatusId:idSchema,
  securityLevels:z.array(z.object({id:idSchema,name:z.string()})),
});
