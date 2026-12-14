import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema, pageSchema} from '../../common';
import {issueListGroupingSchema} from '../issue/schemas';
export * from './schedule';
export * from './activity-schemas';

export const navigationTargetKindSchema = z.enum(['project', 'board', 'dashboard', 'filter', 'plan']);
export const navigationTargetSchema = z.object({kind: navigationTargetKindSchema, id: idSchema}).strict();
export const navigationEntrySchema = navigationTargetSchema.extend({
  name: z.string(),
  projectId: idSchema.optional(),
  visitedAt: z.string().check(dateTimeCheck).nullable(),
  starred: z.boolean(),
});
export const navigationStarSchema = z.object({starred: z.boolean()}).strict();
export const navigationVisitsSchema = z.object({targets: z.array(navigationTargetSchema).min(1).max(20)}).strict();
export const navigationPageSchema = pageSchema.extend({mode: z.enum(['recent', 'starred'])});
export const recentIssueSchema = z.object({
  id: idSchema, key: z.string(), title: z.string(), projectId: idSchema, visitedAt: z.string().check(dateTimeCheck),
});

export const sidebarSectionSchema = z.enum(['work', 'allProjects', 'dashboards', 'boards', 'search', 'starred', 'recent', 'projects']);
export const sidebarSectionsSchema = z.object({
  sections: z.array(sidebarSectionSchema).max(sidebarSectionSchema.options.length)
    .refine(sections => new Set(sections).size === sections.length),
}).strict();
export const listGroupingPreferenceSchema = z.object({groupBy: issueListGroupingSchema.nullable()}).strict();
export const listGroupingChangeSchema = listGroupingPreferenceSchema.extend({
  expected: issueListGroupingSchema.nullable().describe('Previously read grouping value. A stale value is rejected with 409.'),
});

export type NavigationTarget = z.infer<typeof navigationTargetSchema>;
export type NavigationEntry = z.infer<typeof navigationEntrySchema>;
export type RecentIssue = z.infer<typeof recentIssueSchema>;
export type SidebarSection = z.infer<typeof sidebarSectionSchema>;
export type ListGroupingPreference = z.infer<typeof listGroupingPreferenceSchema>;
