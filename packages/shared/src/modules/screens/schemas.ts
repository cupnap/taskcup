import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, nameSchema} from '../../common';

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const name = nameSchema.regex(/^[^\0\p{Cs}\r\n]*$/u);
const description = z.string().trim().max(2000).regex(/^[^\0\p{Cs}]*$/u);
const unique = (items: readonly string[]) => items.length === new Set(items).size;

export const screenVersionSchema = taskcupNumber().int().min(0).max(2147483646);
export const screenKindSchema = z.enum(['screens', 'screen-schemes', 'type-screen-schemes']);
export const screenCoreFields = [
  'title', 'description', 'typeId', 'statusId', 'priorityId', 'assigneeId', 'authorId',
  'parentId', 'labels', 'dueDate', 'securityLevelId', 'resolutionId', 'createdAt', 'updatedAt', 'resolvedAt',
  'components', 'fixVersions', 'affectedVersions', 'storyPoints', 'creator', 'startDate', 'targetDates',
  'environment', 'epicName', 'epicColor', 'epicStatus',
  'goals', 'category',
] as const;
export const screenFieldSchema = taskcupUnion([z.enum(screenCoreFields), id]);
export const screenFieldListSchema = z.array(screenFieldSchema).max(300).refine(unique, 'Choose unique fields');
export const screenTabSchema = z.object({
  id, name, fields: screenFieldListSchema,
}).strict();

const metadata = z.object({name, description}).strict();
const screenDefinition = metadata.extend({
  tabs: z.array(screenTabSchema).min(1).max(30),
  required: screenFieldListSchema.default([]),
});
function validateScreen(value: z.output<typeof screenDefinition>, ctx: z.RefinementCtx) {
  const fields = value.tabs.flatMap(tab => tab.fields);
  if (!unique(value.tabs.map(tab => tab.id)) || !unique(value.tabs.map(tab => tab.name.toLowerCase())))
    ctx.addIssue({code: 'custom', path: ['tabs'], message: 'Choose unique tab names and IDs'});
  if (fields.length > 300 || !unique(fields))
    ctx.addIssue({code: 'custom', path: ['tabs'], message: 'A field can appear on only one tab'});
  if (value.required.some(field => !idSchema.safeParse(field).success && !fields.includes(field)))
    ctx.addIssue({code: 'custom', path: ['required'], message: 'Required fields must be on the screen'});
}
export const screenInputSchema = screenDefinition.superRefine(validateScreen);
export const screenUpdateSchema = screenDefinition.extend({version: screenVersionSchema}).superRefine(validateScreen);
const entry = {id, version: screenVersionSchema};
export const screenSchema = screenDefinition.extend(entry);

export const screenSchemeInputSchema = metadata.extend({
  defaultScreenId: id,
  createScreenId: id.nullable().default(null),
  editScreenId: id.nullable().default(null),
  viewScreenId: id.nullable().default(null),
});
export const screenSchemeSchema = screenSchemeInputSchema.extend(entry);
export const screenSchemeUpdateSchema = screenSchemeInputSchema.extend({version: screenVersionSchema});
const mapping = z.object({typeId: id, schemeId: id}).strict();
export const typeScreenSchemeInputSchema = metadata.extend({
  defaultSchemeId: id,
  mappings: z.array(mapping).max(300).refine(items => unique(items.map(item => item.typeId)), 'Choose unique issue types'),
});
export const typeScreenSchemeSchema = typeScreenSchemeInputSchema.extend(entry);
export const typeScreenSchemeUpdateSchema = typeScreenSchemeInputSchema.extend({version: screenVersionSchema});
export const screenEntrySchema = taskcupUnion([screenSchema, screenSchemeSchema, typeScreenSchemeSchema]);
const screenSaveWarning = z.object({code: z.literal('SCREEN_FIELDS_REMOVED'), fields: z.array(id)}).strict();
export const screenEntrySaveSchema = taskcupUnion([
  screenSchema.extend({warnings: z.array(screenSaveWarning).optional()}), screenSchemeSchema, typeScreenSchemeSchema,
]);
export const screenEntryInputSchema = taskcupUnion([screenInputSchema, screenSchemeInputSchema, typeScreenSchemeInputSchema]);
export const screenEntryUpdateSchema = taskcupUnion([screenUpdateSchema, screenSchemeUpdateSchema, typeScreenSchemeUpdateSchema]);

export const screenSectionSchema = z.enum(['description', 'context', 'empty', 'hidden']);
const layoutField = z.object({field: screenFieldSchema, section: screenSectionSchema}).strict();
export const screenLayoutSchema = z.object({
  version: screenVersionSchema,
  fields: z.array(layoutField).max(300).refine(items => unique(items.map(item => item.field)), 'Choose unique fields'),
}).strict();
export const screenAssignmentSchema = z.object({schemeId: id.nullable(), version: screenVersionSchema}).strict();
export const screenPinsSchema = z.object({version: screenVersionSchema, fields: screenFieldListSchema}).strict();
export const screenOptionSchema = z.object({id: screenFieldSchema, name: z.string()}).strict();
export const screenLayoutSettingsSchema = screenLayoutSchema.extend({
  available: z.array(screenOptionSchema),
  view: screenSchema.nullable(),
});
export const issueScreensSchema = z.object({
  view: screenSchema.nullable(), edit: screenSchema.nullable(),
  layout: screenLayoutSchema.shape.fields,
  pins: screenFieldListSchema, pinVersion: screenVersionSchema, canConfigure: z.boolean(), canPin: z.boolean(),
}).strict();
export const screenEditFields = [
  'title', 'description', 'typeId', 'priorityId', 'assigneeId', 'parentId', 'labels', 'dueDate', 'securityLevelId',
  'components', 'fixVersions', 'affectedVersions', 'storyPoints', 'startDate', 'targetDates',
  'environment', 'epicName', 'epicColor', 'epicStatus',
  'goals', 'category',
] as const satisfies readonly ScreenField[];
export const screenCreateFields = [
  ...screenEditFields, 'statusId',
] as const satisfies readonly ScreenField[];

export type ScreenKind = z.infer<typeof screenKindSchema>;
export type ScreenField = z.infer<typeof screenFieldSchema>;
export type Screen = z.infer<typeof screenSchema>;
export type ScreenTab = z.infer<typeof screenTabSchema>;
export type ScreenScheme = z.infer<typeof screenSchemeSchema>;
export type TypeScreenScheme = z.infer<typeof typeScreenSchemeSchema>;
export type ScreenLayout = z.infer<typeof screenLayoutSchema>;
export type ScreenLayoutSettings = z.infer<typeof screenLayoutSettingsSchema>;
export type ScreenAssignment = z.infer<typeof screenAssignmentSchema>;
export type ScreenPins = z.infer<typeof screenPinsSchema>;
export type ScreenOption = z.infer<typeof screenOptionSchema>;
export type IssueScreens = z.infer<typeof issueScreensSchema>;

export type ScreenSaveWarning = z.infer<typeof screenSaveWarning>;
