import { z } from 'zod';
import {offsetDateTimeCheck} from '../../validation';
import { idSchema, nameSchema, pageSchema } from '../../common';

export const editorFieldSchema = z.enum(['description', 'comment']);
export const editorRendererSchema = z.enum(['rich', 'plain']);
const renderers = z.object({description: editorRendererSchema, comment: editorRendererSchema}).strict();
export const editorSettingsSchema = z.object({renderers}).strict();
export const editorSettingsPatchSchema = z.object({
  renderers: renderers.partial().refine((value) => Object.keys(value).length > 0, 'Choose at least one field'),
  confirmLoss: z.literal(true).optional().describe("Required when changing a visual field to plain text"),
}).strict();
const singleLine = /^[^\0\p{Cs}\r\n]*$/u;
const templateItem = z.string().trim().min(1).max(255).regex(singleLine);
export const checklistTemplatesPerProject = 200;
export const checklistTemplateItemsMax = 100;
export const checklistTemplateInputSchema = z.object({
  name: nameSchema.regex(singleLine),
  items: z.array(templateItem).min(1).max(checklistTemplateItemsMax),
}).strict();
export const checklistTemplatePatchSchema = checklistTemplateInputSchema.partial().strict()
  .refine((value) => Object.keys(value).length > 0, 'No template changes');
export const checklistTemplateListSchema = pageSchema;

export type EditorField = z.infer<typeof editorFieldSchema>;
export type EditorRenderer = z.infer<typeof editorRendererSchema>;
export type EditorSettings = z.infer<typeof editorSettingsSchema>;
export type ChecklistTemplate = {
  id: string; projectId: string; name: string; items: string[]; createdAt: string; updatedAt: string;
};
export const checklistTemplateSchema = z.object({
  id: idSchema, projectId: idSchema, name: z.string(), items: z.array(z.string()),
  createdAt: z.string().check(offsetDateTimeCheck), updatedAt: z.string().check(offsetDateTimeCheck),
});
export const defaultEditorSettings: EditorSettings = {renderers: {description: 'rich', comment: 'rich'}};
