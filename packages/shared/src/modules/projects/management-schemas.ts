import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';

const mappings = <T extends z.ZodTypeAny>(value:T) => taskcupRecord(idSchema,value)
  .refine(entries=>Object.keys(entries).length<=100,'Choose at most 100 mappings');
export const projectManagementMigrationInputSchema = z.object({
  targetProjectId:idSchema,
  typeMappings:mappings(idSchema).optional(),
  securityLevelMappings:mappings(idSchema.nullable()).optional(),
}).strict();
export const projectManagementMigrationSchema = z.object({
  id:idSchema,targetProjectId:idSchema,processed:taskcupNumber().int().nonnegative(),total:taskcupNumber().int().nonnegative(),
  state:z.enum(['queued','running','completed','failed']),errorCode:z.string().nullable(),
}).strict();
export type ProjectManagementMigration = z.infer<typeof projectManagementMigrationSchema>;
export type ProjectManagementMigrationInput = z.infer<typeof projectManagementMigrationInputSchema>;
