import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {idSchema} from '../../common';

export const builtInProjectTemplateSchema = z.enum([
  'scrum','kanban','bug-tracking','top-level-planning','project-management','task-tracking','process-control',
  'content-management','recruitment','document-approval','lead-tracking','budget','campaign','event-planning','procurement',
]);
export type BuiltInProjectTemplate = z.infer<typeof builtInProjectTemplateSchema>;
export const projectTemplateIdSchema = taskcupUnion([builtInProjectTemplateSchema,idSchema]);
