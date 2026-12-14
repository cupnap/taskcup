import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {idSchema} from '../../common';
import {issueKeySchema} from '../issue/schemas';
import {screenFieldSchema, screenSectionSchema} from '../screens/schemas';

const uuid = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
export const notificationHelperInputSchema = z.object({
  issueKey: issueKeySchema,
  userId: uuid,
  actorId: uuid.optional(),
  worklogId: uuid.optional(),
  publicWorklog: taskcupPipeline(z.enum(['true', 'false']).transform(value => value === 'true')).prefault('false'),
  mentioned: taskcupPipeline(z.enum(['true', 'false']).transform(value => value === 'true')).prefault('false'),
}).strict();

const distributionReason = z.enum(['eligible', 'inactive', 'cannotView', 'archived', 'notInScheme', 'ownActionMuted', 'eventDisabled', 'contextNeeded']);
export const notificationHelperResultSchema = z.object({
  issueKey: issueKeySchema,
  scheme: z.object({id: idSchema, name: z.string()}).strict(),
  matched: z.array(z.string()),
  inApp: distributionReason,
  email: taskcupUnion([distributionReason, z.enum(['mailDisabled', 'smtpUnavailable', 'smtpPaused'])]),
  timing: z.enum(['immediate', 'grouped', 'daily']).nullable(),
}).strict();
export type NotificationHelperResult = z.infer<typeof notificationHelperResultSchema>;

export const fieldHelperQuerySchema = z.object({issueKey: issueKeySchema, fieldId: screenFieldSchema}).strict();
const named = z.object({id: idSchema, name: z.string()}).strict();
export const fieldHelperOperations = ['create', 'edit', 'view'] as const;
export const fieldHelperResultSchema = z.object({
  issueKey: issueKeySchema,
  field: z.object({id: screenFieldSchema, name: z.string()}).strict(),
  configuration: z.object({
    reason: z.enum(['visible', 'hidden', 'context']),
    scheme: named.nullable(), configuration: named.nullable(), context: named.nullable(), required: z.boolean(),
  }).strict(),
  screens: z.array(z.object({
    operation: z.enum(fieldHelperOperations),
    reason: z.enum(['builtIn', 'listed', 'notListed', 'readOnly', 'permission', 'notApplicable', 'notAvailable']),
    screen: named.nullable(), tab: z.string().nullable(), required: z.boolean(),
  }).strict()),
  layout: z.object({
    reason: z.enum(['default', 'hidden', 'empty', 'visible', 'notOnViewScreen', 'notAvailable']),
    section: screenSectionSchema.nullable(),
  }).strict(),
}).strict();
export type FieldHelperResult = z.infer<typeof fieldHelperResultSchema>;
