import { taskcupPipeline } from '../../validation-pipeline';
import { z } from 'zod';
import { idSchema,pageSchema } from '../../common';
import { issueKeySchema, issueSearchTextSchema } from '../issue/schemas';
import { projectKeySchema } from '../projects/schemas';
import { queryColumnsParam, type QueryCell, type QueryColumn } from './saved';

export const queryGlobalSearchSchema = z.object({
  text: issueSearchTextSchema.refine(text => text.length > 0),
}).strict();

export function queryGlobalSearchTerms(input: string): { keyPrefix?: string; words?: string } {
  const words = input.trim();
  if (!words) return {};
  const issue = issueKeySchema.safeParse(words);
  if (issue.success) return { keyPrefix: issue.data };
  const project = projectKeySchema.safeParse(words.toUpperCase());
  return project.success ? { keyPrefix: project.data, words } : { words };
}

export const queryPageSchema = pageSchema.extend({ q: z.string().default('') });
export const querySearchSchema = queryPageSchema.extend({filterId:idSchema.optional(), columns: queryColumnsParam.optional() });
export const querySuggestionSchema = pageSchema
  .extend({
    field: z.string().min(1).max(128).optional(),
    quoted: taskcupPipeline(z.enum(['true', 'false']).transform((value) => value === 'true')).optional(),
    q: z.string().max(8192).optional(),
    prefix: z.string().max(254).regex(/^[^\0]*$/).default(''),
  })
  .strict()
  .refine(({field, q}) => field === undefined || q === undefined, {path: ['q']});
export type QueryIssue = {
  id: string;
  projectId: string;
  key: string;
  title: string;
  highlight: string | null;
  values?: Partial<Record<QueryColumn, QueryCell>>;
};
export * from './saved';
export * from './subscriptions';
export * from './jql';

export * from './diagnostics';
export * from './field-path';

// Serialize text matching in TQL. The query compiler handles SQL parameters.
export function tqlTextMatch(field:'summary'|'text',text:string) {
  return `${field} ~ ${JSON.stringify(text)}`;
}
