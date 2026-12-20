import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck, optionalWithoutDefault} from '../../validation';
import { nameSchema, idSchema, searchPageSchema } from '../../common';
import type { Action, ProjectRole } from '../../access';
import {projectUrlSchema} from './catalogue-schemas';
import {projectTemplateIdSchema} from './template-ids';
export * from './template-ids';
export const projectTrashDays = 60;
export const maxProjectKeyLength = 255;
export const projectKeyInputPattern = '[A-Z][A-Z0-9_]{1,254}';
export const projectKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{1,254}$/);
export const projectTypeSchema = z.enum(['software','business']);
export const projectManagementSchema = z.enum(['company','team']);
export const projectAccessModeSchema = z.enum(['private','limited','open']);
export const projectDefaultAssigneeSchema = z.enum(['unassigned','projectLead']);
export const projectFeatureSchema = z.enum(['backlog','sprints','timeline','reports','estimation','releases','code','deployments','pages']);
export const projectFeaturesSchema = taskcupRecord(projectFeatureSchema, z.boolean());
export type ProjectFeature = z.infer<typeof projectFeatureSchema>;
type ProjectManagement = z.infer<typeof projectManagementSchema>;
const companyProjectFeatures: readonly ProjectFeature[] = ['timeline'];
export function availableProjectFeatures(management: ProjectManagement | undefined): readonly ProjectFeature[] {
  return management === 'team' ? projectFeatureSchema.options : companyProjectFeatures;
}
export function projectFeatureEnabled(project: {features?: Partial<Record<ProjectFeature, boolean>>} | undefined, feature: ProjectFeature) {
  return project?.features?.[feature] !== false;
}
export const projectAvatarSchema = taskcupUnion([
  z.enum(['folder','software','business','rocket','bug','briefcase','team']),
  z.string().max(90_000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/)
    .refine(value => (value.length - value.indexOf(',') - 1) % 4 === 0),
]);
const projectConfiguration = z.object({
  type: projectTypeSchema,
  management: projectManagementSchema,
  accessMode: projectAccessModeSchema,
  defaultAssignee: projectDefaultAssigneeSchema,
  url: projectUrlSchema.nullable(),
  avatar: projectAvatarSchema.nullable(),
  categoryId: idSchema.nullable(),
  features: projectFeaturesSchema,
}).partial();
export const projectCatalogueQuerySchema = searchPageSchema.extend({
  type: projectTypeSchema.optional(), categoryId: idSchema.optional(), starred: z.enum(['true','false']).optional(),
});
export const projectTemplateSchema = z.object({
  id:projectTemplateIdSchema, name:nameSchema, description:z.string(), type:projectTypeSchema,
  management:projectManagementSchema.optional(), builtIn:z.boolean(),
  // On creation: the fields that the source of the project closed. Rules over them wait for an administrator in a new project.
  closedFields:z.array(z.string()).optional(),
}).strict();
export type ProjectTemplate = z.infer<typeof projectTemplateSchema>;
const templateSubjects = taskcupPipeline(idSchema.transform(value=>value.toLowerCase())).array().max(100)
  .refine(ids=>new Set(ids).size===ids.length,'Choose unique access recipients');
export const projectTemplateAccessSchema = z.object({userIds:templateSubjects,groupIds:templateSubjects}).strict().nullable();
export const projectTemplateManagementSchema = projectTemplateSchema.extend({
  management:projectManagementSchema,builtIn:z.literal(false),access:projectTemplateAccessSchema,
});
export type ProjectTemplateManagement = z.infer<typeof projectTemplateManagementSchema>;
export type ProjectTemplateAccess = z.infer<typeof projectTemplateAccessSchema>;
const templateMetadataSchema = z.object({
  name:nameSchema,description:z.string().trim().max(4000).regex(/^[^\0]*$/).default(''),access:projectTemplateAccessSchema.optional(),
}).strict();
export const createProjectTemplateSchema = templateMetadataSchema.extend({sourceProjectId:idSchema});
export const updateProjectTemplateSchema = templateMetadataSchema.partial().extend({
  description: optionalWithoutDefault(templateMetadataSchema.shape.description),
}).refine(input=>Object.keys(input).length>0);
const editableKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{1,254}$/).toUpperCase();
export const createProjectSchema = z
  .object({
    key: editableKey,
    name: nameSchema,
    description: z
      .string()
      .trim()
      .max(4000)
      .regex(/^[^\0]*$/)
      .default(''),
    leadId: idSchema.optional(),
    templateId: projectTemplateIdSchema.optional(),
    shareConfigurationFrom: idSchema.optional(),
  })
  .extend(projectConfiguration.shape)
  .extend({
    categoryId:projectConfiguration.shape.categoryId.describe(
      'Setting or clearing a category requires site administration. API tokens also need the system:admin scope.',
    ),
  })
  .strict();
export const updateProjectSchema = createProjectSchema
  .omit({ management: true, templateId:true, shareConfigurationFrom:true })
  .partial()
  .extend({
    description: optionalWithoutDefault(createProjectSchema.shape.description),
    archived: z.boolean().optional(),
    key:editableKey.optional().describe('Changing the key requires site administration. API tokens also need the system:admin scope.'),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0);
export function projectUpdateAction(input: unknown) {
  return input !== null && typeof input === 'object' && 'archived' in input &&
    input.archived === false && Object.keys(input).length === 1
    ? 'project.restore' as const
    : 'project.update' as const;
}
export type Project = {
  id: string;
  key: string;
  name: string;
  description: string;
  leadId: string;
  leadName: string;
  archived: boolean;
  role: ProjectRole | null;
  actions: Action[];
  readActions?: Action[];
  categoryName?: string;
  starred?: boolean;
  trashedAt?: string;
  trashedByName?: string;
  purgeAt?: string;
  purgeScheduled?: boolean;
} & z.infer<typeof projectConfiguration>;

export const projectResultSchema = z.object({
  id:idSchema, key:projectKeySchema, name:nameSchema, description:z.string(),
  leadId:idSchema, leadName:z.string(), archived:z.boolean(),
  role:z.enum(['admin','member','viewer']).nullable(),
  actions:z.array(z.string()), readActions:z.array(z.string()).optional(),
  ...projectConfiguration.shape, categoryName:z.string().optional(), starred:z.boolean().optional(), trashedAt:z.string().check(dateTimeCheck).optional(),
  trashedByName:z.string().optional(), purgeAt:z.string().check(dateTimeCheck).optional(), purgeScheduled:z.boolean().optional(),
}).strict();

export * from './catalogue-schemas';
export * from './management-schemas';
export * from './work-type-schemas';
