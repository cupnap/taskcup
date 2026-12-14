import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {optionalWithoutDefault} from '../../validation';
import {idSchema} from '../../common';
import {issueConfigTypeInput,issueConfigTypeSchema} from '../issue-config/schemas';

const revision = taskcupNumber().int().min(1).max(2_147_483_646);
export const projectWorkTypeSchema = issueConfigTypeSchema.extend({isDefault:z.boolean()}).strict();
export type ProjectWorkType = z.infer<typeof projectWorkTypeSchema>;
export const createProjectWorkTypeSchema = issueConfigTypeInput;
export const updateProjectWorkTypeSchema = issueConfigTypeInput.omit({level:true}).partial().extend({
  description: optionalWithoutDefault(issueConfigTypeInput.shape.description),
  icon: optionalWithoutDefault(issueConfigTypeInput.shape.icon),
  version:revision,
});
export const deleteProjectWorkTypeSchema = z.object({replacementId:idSchema.optional()}).strict();
export const defaultProjectWorkTypeSchema = z.object({typeId:idSchema}).strict();

export const projectWorkTypeRemovalSchema = z.object({id:idSchema,migrationId:idSchema.optional()}).strict();
