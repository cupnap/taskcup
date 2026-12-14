import { taskcupUnion, taskcupRecord, taskcupNumber, offsetDateTimeCheck, actions, externalAuthorSchema, commentReactionCountSchema, commentVisibilitySchema, hiddenIssueCreationSchema, idSchema, issueConfigResolutionSchema, issueListGroupValueSchema, issueVersionSchema, richDocumentSchema, type Action, type Issue, type IssueComment } from '@taskcup/shared';
import { z } from 'zod';

const timestamp = z.string().check(offsetDateTimeCheck);
const option = {id: idSchema, name: z.string(), position: taskcupNumber().int()};
const person = z.object({id: idSchema, name: z.string(), active: z.boolean().optional()}).strict();

const lostNodes = z.array(z.string()).optional().describe(
  'Node and mark types lost when a string replaced the previous document. The full previous document is available in history.',
);

export const issueResponseSchema = z.object({
  id: idSchema, key: z.string(), number: taskcupNumber().int().positive(), projectId: idSchema, title: z.string(),
  typeId: idSchema, statusId: idSchema, priorityId: idSchema, authorId: idSchema, assigneeId: idSchema.nullable(), parentId: idSchema.nullable(),
  type: z.object({...option, catalogueId:idSchema.optional(), icon:z.string().nullable().optional(), description:z.string().optional(), subtask: z.boolean(), epic: z.boolean(), isDefault: z.boolean(), hierarchyLevel: taskcupNumber().int().optional()}).strict(),
  status: z.object({...option, category: z.enum(['todo', 'in_progress', 'done']), color: z.string().optional(), isDefault: z.boolean()}).strict(),
  priority: z.object({...option, icon:z.string().nullable().optional(), color:z.string().nullable().optional(), description:z.string().optional(), isDefault: z.boolean()}).strict(),
  author: person, assignee: person.nullable(), labels: z.array(z.string()), dueDate: z.string().date().nullable(),
  createdAt: timestamp, updatedAt: timestamp, resolvedAt: timestamp.nullable(),
  version: issueVersionSchema,
  extensions: taskcupRecord(z.string(),z.unknown()).optional().describe('Values contributed by installed modules, keyed by extension name'),
  archived: z.boolean().optional(),
  archivedAt: timestamp.optional(),
  resolution: issueConfigResolutionSchema.pick({id:true,name:true,legacyKey:true,isDefault:true}).nullable().optional(),
  description: z.string().describe('Markdown projection of descriptionDocument, or the literal value of a plain field'),
  descriptionDocument: richDocumentSchema,
  descriptionVersion: taskcupNumber().int().positive(),
  lostNodes,
  mentions: z.array(person).optional(),
  actions: z.array(z.enum(actions as [Action, ...Action[]])).describe('Actions the caller may perform on this issue'),
}).strict() satisfies z.ZodType<Issue>;

export const issueCreationResultSchema = taskcupUnion([hiddenIssueCreationSchema, issueResponseSchema]);
export const issueListItemSchema = issueResponseSchema.omit({
  archived: true, archivedAt: true, resolution: true, description: true, descriptionDocument: true,
  descriptionVersion: true, version: true, lostNodes: true, mentions: true, actions: true,
}).extend({
  version: issueVersionSchema.optional(),
  hasChildren: z.boolean().optional(),
  epic: issueResponseSchema.pick({id: true, key: true, title: true, projectId: true}).optional(),
  groupValues: z.array(issueListGroupValueSchema).optional(),
});

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _everyIssueField: Same<keyof z.output<typeof issueResponseSchema>, keyof Issue> = true;

export const commentResponseSchema = z.object({
  id: idSchema, issueId: idSchema, authorId: idSchema, author: person,externalAuthor:externalAuthorSchema.optional(), internal:z.literal(true).optional(),
  body: z.string().describe('Markdown projection of bodyDocument, or the literal value of a plain field'),
  bodyDocument: richDocumentSchema, version: taskcupNumber().int().positive(), lostNodes,
  editor:person.optional(),
  createdAt: timestamp, editedAt: timestamp.nullable(), visibility:commentVisibilitySchema, pinned:z.boolean(),
  reactions:z.array(commentReactionCountSchema), mentions: z.array(person).optional(),
}).strict() satisfies z.ZodType<IssueComment>;
