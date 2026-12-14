import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {optionalWithoutDefault} from '../../validation';
import {idSchema, nameSchema, pageResultSchema, searchPageSchema} from '../../common';

const description = z.string().trim().max(2000).regex(/^[^\0]*$/);
const membership = z.enum(['invite', 'open']);
export const teamPersonSchema = z.object({id: idSchema, name: nameSchema}).strict();
export const teamOptionSchema = z.object({id: idSchema, name: z.string().max(120), archived: z.boolean()}).strict();
export const teamSummarySchema = teamOptionSchema.extend({name: nameSchema, description, membership, version: taskcupNumber().int().positive()});
export const teamProfileSchema = teamSummarySchema.extend({
  members: z.array(teamPersonSchema),
  nextMemberCursor: z.string().nullable(),
  canManage: z.boolean(),
  isMember: z.boolean(),
}).strict();
export const teamCreateSchema = z.object({
  name: nameSchema,
  description: description.default(''),
  membership: membership.default('invite'),
}).strict();
export const teamPatchSchema = teamCreateSchema.partial().extend({
  description: optionalWithoutDefault(teamCreateSchema.shape.description),
  membership: optionalWithoutDefault(teamCreateSchema.shape.membership),
  version: taskcupNumber().int().positive().optional(),
}).strict().refine(value => value.name !== undefined || value.description !== undefined || value.membership !== undefined);
export const teamPageSchema = pageResultSchema(teamSummarySchema);
export const teamPeoplePageSchema = pageResultSchema(teamPersonSchema);
export const teamSearchSchema = searchPageSchema;
export type TeamOption = z.infer<typeof teamOptionSchema>;
export type TeamPerson = z.infer<typeof teamPersonSchema>;
export type TeamSummary = z.infer<typeof teamSummarySchema>;
export type TeamProfile = z.infer<typeof teamProfileSchema>;
export const teamOperationSchema = z.enum(['created', 'updated', 'archived', 'memberAdded', 'memberRemoved']);
export const isTeamSiteEvent = (event: string) => event === 'teams.changed' || event === 'teams.hierarchy.changed';

const hierarchyLevelSchema = z.object({
  level: taskcupNumber().int().min(-1).max(31),
  name: nameSchema,
  typeIds: z.array(idSchema).max(10000),
}).strict();
const hierarchyConfiguration = z.object({
  version: taskcupNumber().int().positive(),
  levels: z.array(hierarchyLevelSchema).min(3).max(33),
}).strict();
export const issueHierarchyTransferSchema = z.object({
  id: idSchema,
  state: z.enum(['queued','running','completed','failed']),
  total: taskcupNumber().int().nonnegative(),
  processed: taskcupNumber().int().nonnegative(),
  errorCode: z.string().nullable(),
}).strict();
export const issueHierarchySettingsSchema = hierarchyConfiguration.extend({transfer: issueHierarchyTransferSchema.optional()});
export const updateIssueHierarchySchema = hierarchyConfiguration.extend({confirm: z.boolean().optional()});
export type IssueHierarchySettings = z.infer<typeof issueHierarchySettingsSchema>;
export type IssueHierarchyUpdate = z.infer<typeof updateIssueHierarchySchema>;
