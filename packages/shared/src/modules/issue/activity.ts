import { taskcupNumber } from '../../validation-number';
import {commentOrderSchema, commentReactionCountSchema, commentVisibilitySchema, type CommentVisibility} from '../comment/schemas';
import {captchaSchema} from '../identity/schemas';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { externalAuthorSchema,idSchema,pageSchema,type ExternalAuthor } from '../../common';
import {worklogSchema, type Worklog} from '../worklog/schemas';
import type { IssuePerson } from './schemas';
import { plainDocumentTextSchema, richDocumentSchema, richTextSchema, type RichDocument } from '../document/schemas';
import type { IssueMention } from '../notification/mentions';

export const issueCommentTextSchema = plainDocumentTextSchema
  .refine((body) => body.trim().length > 0, 'Comment must contain text');
const commentBody = z.object({body: richTextSchema(issueCommentTextSchema), visibility:commentVisibilitySchema.optional()}).strict();
export const createIssueCommentSchema = commentBody.extend({captcha:captchaSchema.optional().describe('Required for anonymous comments. Obtain a challenge from POST /issues/{issueKey}/comments/captcha.')});
export const issueCommentVersionSchema = taskcupNumber().int().min(1).max(2147483647)
  .describe('Comment version the edit is based on. A stale version is rejected with 409 CONFLICT; a successful change increments it.');
export const updateIssueCommentSchema = commentBody.extend({
  body: createIssueCommentSchema.shape.body.describe('In a visual field, a Markdown or wiki string replaces the entire comment after conversion. Send a RichDocument for a structured edit. A plain field stores a string literally.'),
  version: issueCommentVersionSchema,
}).strict();
export const issueCommentPageSchema = pageSchema.extend({order:commentOrderSchema.default('newest')});
export const issueActivityPageSchema = issueCommentPageSchema.extend({
  kind: z.enum(['all', 'comments', 'history', 'worklog']).default('all'),
});

export type IssueActivityKind = z.infer<typeof issueActivityPageSchema>['kind'];

export type IssueComment = {
  id: string;
  issueId: string;
  authorId: string;
  author: IssuePerson;
  editor?: IssuePerson;
  externalAuthor?: ExternalAuthor;
  internal?: true;
  body: string;
  bodyDocument: RichDocument;
  version: number;
  visibility: CommentVisibility;
  pinned: boolean;
  reactions: z.infer<typeof commentReactionCountSchema>[];
  lostNodes?: string[];
  mentions?: IssueMention[];
  createdAt: string;
  editedAt: string | null;
};

export type IssueHistoryDisplay = {
  labelKey: string;
  fieldName?: string;
  beforeText?: string | null;
  afterText?: string | null;
};

export type IssueHistory = {
  id: string;
  issueId: string;
  actorId: string;
  actor: IssuePerson;
  field: string;
  before: unknown;
  after: unknown;
  display?: IssueHistoryDisplay;
  createdAt: string;
};

export type IssueActivityItem = { id: string; createdAt: string } & (
  { kind: 'comment'; comment: IssueComment } |
  { kind: 'history'; history: IssueHistory } |
  { kind: 'worklog'; worklog: Worklog }
);

export type IssueWatchState = { watching: boolean; count: number };

const activityTimestamp = z.string().check(dateTimeCheck);
const activityPerson = z.object({id: idSchema, name: z.string(), active: z.boolean().optional()});
const activityIdentity = {id: idSchema, issueId: idSchema, createdAt: activityTimestamp};
const activityEnvelope = {id: idSchema, createdAt: activityTimestamp};
export const issueActivityItemSchema = z.discriminatedUnion('kind', [
  z.object({...activityEnvelope, kind: z.literal('comment'), comment: z.object({
    ...activityIdentity, authorId: idSchema, author:activityPerson,body:z.string(),bodyDocument:richDocumentSchema,version:issueCommentVersionSchema,
    visibility:commentVisibilitySchema, pinned:z.boolean(), reactions:z.array(commentReactionCountSchema),
    externalAuthor:externalAuthorSchema.optional(),internal:z.literal(true).optional(),
    mentions: z.array(activityPerson).optional(), editedAt: activityTimestamp.nullable(),
  })}),
  z.object({...activityEnvelope, kind: z.literal('history'), history: z.object({
    ...activityIdentity, actorId: idSchema, actor: activityPerson, field: z.string(),
    before: z.unknown().optional(), after: z.unknown().optional(),
    display: z.object({
      labelKey: z.string(), fieldName: z.string().optional(),
      beforeText: z.string().nullable().optional(), afterText: z.string().nullable().optional(),
    }).optional(),
  })}),
  z.object({...activityEnvelope, kind: z.literal('worklog'), worklog: worklogSchema}),
]);
