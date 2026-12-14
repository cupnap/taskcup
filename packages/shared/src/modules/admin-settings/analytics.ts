import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {offsetDateTimeCheck} from '../../validation';
import {idSchema, pageResultSchema} from '../../common';

const count = taskcupNumber().int().nonnegative();
export const siteUsageSchema = z.object({
  activeUsers: count,
  activeUsers30d: count,
  projects: count,
  archivedProjects: count,
  issues: count,
  boards: count,
  dashboards: count,
}).strict();

export const siteConfigurationKindSchema = z.enum([
  'custom-field', 'custom-field-scheme', 'issue-type-scheme', 'priority-scheme',
  'permission-scheme', 'notification-scheme', 'workflow-scheme',
]);
export const siteFieldDependencySchema = z.object({
  kind: z.enum(['saved-filter','board-filter','dashboard-widget','report-widget','webhook-subscription','automation-rule','chat-subscription']),
  id: idSchema,
  name: z.string(),
  containerId: idSchema,
  containerName: z.string().optional(),
}).strict();
export const siteFieldNarrowedSchema = z.object({projectIds:z.array(idSchema)}).strict();
export type SiteFieldDependency = z.infer<typeof siteFieldDependencySchema>;

export const siteConfigurationItemSchema = z.object({
  id: idSchema,
  name: z.string(),
  kind: siteConfigurationKindSchema,
  used: z.boolean(),
  issueCount: count.optional(),
  lastValueUpdate: z.string().check(offsetDateTimeCheck).nullable().optional(),
  cleanupEligible: z.boolean(),
  narrowable: z.literal(true).optional(),
  dependencies: z.array(siteFieldDependencySchema).optional(),
}).strict();
export const siteConfigurationPageSchema = pageResultSchema(siteConfigurationItemSchema);

export type SiteUsage = z.infer<typeof siteUsageSchema>;
export type SiteConfigurationItem = z.infer<typeof siteConfigurationItemSchema>;
