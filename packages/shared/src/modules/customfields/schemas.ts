import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {optionalWithoutDefault} from '../../validation';
import {richDocumentSchema} from '../document/schemas';
import {editorRendererSchema} from '../editor/schemas';
import {idSchema, nameSchema, pageSchema} from '../../common';
import {installedPluginFieldTypeSchema, pluginFieldTypeRefSchema, type PluginFieldType} from '../plugins/field-extensions';

export const customFieldKindSchema = z.enum([
  'text',
  'textarea',
  'number',
  'date',
  'datetime',
  'select',
  'multiselect',
  'user',
  'users',
  'labels',
  'url',
  'version',
  'versions',
  'cascade',
  'radio',
  'checkboxes',
  'group',
  'groups',
  'project',
  'readonly',
  'hidden-switch',
]);
const uuid = taskcupPipeline(idSchema.transform((id) => id.toLowerCase()));
const description = z.string().max(2000).regex(/^[^\0\p{Cs}]*$/u);
export const customFieldOptionSchema = z.object({
  id: uuid,
  name: nameSchema,
  parentId: uuid.optional(),
  disabled: z.boolean().optional(),
}).strict();
export const customFieldChoices = ['select', 'multiselect', 'radio', 'checkboxes', 'cascade'] as const;
export const customFieldMultipleChoices = ['multiselect', 'checkboxes'] as const;
export const isCustomTextField = (kind: CustomFieldKind) => kind === 'text' || kind === 'textarea';
const fieldValueSchema = taskcupUnion([z.string(), z.array(z.string()), taskcupNumber().finite(), z.boolean(), richDocumentSchema]).nullable();
export type CustomFieldValue = z.infer<typeof fieldValueSchema>;
export const customFieldValuesSchema = taskcupRecord(taskcupPipeline(idSchema.transform((id) => id.toLowerCase())), fieldValueSchema)
  .refine((values) => Object.keys(values).length <= 300)
  .describe('Custom field values by definition ID. A Markdown or wiki string replaces the whole visual text value; use a document for structured edits. Plain fields store strings literally.');
const contextFields = {
  projectIds: z.array(uuid).max(200).default([]),
  typeIds: z.array(uuid).max(200).default([]),
  options: z.array(taskcupUnion([customFieldOptionSchema, nameSchema])).max(300).default([]),
  defaultValue: fieldValueSchema.optional(),
};
export type CustomFieldOption = z.infer<typeof customFieldOptionSchema>;
export const customFieldDefinitionSchema = z
  .object({
    name: nameSchema,
    kind: customFieldKindSchema,
    ...contextFields,
    renderer: editorRendererSchema.optional(),
    pluginType: pluginFieldTypeRefSchema.optional(),
    description: description.default(''),
    helpText: description.default(''),
    required: z.boolean().default(false),
  })
  .strict();
export type CustomFieldKind = z.infer<typeof customFieldKindSchema>;
export const isVersionCustomField = (kind: CustomFieldKind) => kind === 'version' || kind === 'versions';
export type CustomFieldDefinition = Omit<z.infer<typeof customFieldDefinitionSchema>, 'options' | 'renderer' | 'pluginType'> & {
  options: CustomFieldOption[];
  id: string;
  ownerProjectId: string | null;
  contextId?: string | null;
  renderer?: 'plain' | 'rich' | null;
  pluginType?: PluginFieldType | null;
  pluginRevision?: number | null;
  sourceClosed?: {canShow: boolean};
  rulesUnconfirmed?: true;
};

export const customFieldListSchema = pageSchema.extend({typeId: idSchema.optional(), manage: z.literal('true').optional()});
export const customFieldPatchSchema = customFieldDefinitionSchema.partial().extend({
  description: optionalWithoutDefault(customFieldDefinitionSchema.shape.description),
  helpText: optionalWithoutDefault(customFieldDefinitionSchema.shape.helpText),
  required: optionalWithoutDefault(customFieldDefinitionSchema.shape.required),
  projectIds: optionalWithoutDefault(customFieldDefinitionSchema.shape.projectIds),
  typeIds: optionalWithoutDefault(customFieldDefinitionSchema.shape.typeIds),
  options: optionalWithoutDefault(customFieldDefinitionSchema.shape.options),
  confirmLoss: z.literal(true).optional().describe('Required when changing an existing visual field to plain text.'),
  expectedRevision:taskcupNumber().int().positive().max(2147483647).optional().describe('Current revision of an app-backed field.'),
}).refine(({confirmLoss: _, expectedRevision: _revision, ...value}) => Object.keys(value).length > 0);
export const customFieldResponseSchema = customFieldDefinitionSchema.extend({
  id: idSchema,
  ownerProjectId: idSchema.nullable(),
  options: z.array(customFieldOptionSchema),
  renderer: editorRendererSchema.nullable().optional(),
  pluginType: installedPluginFieldTypeSchema.nullable().optional(),
  pluginRevision:taskcupNumber().int().positive().nullable().optional(),
  contextId: idSchema.nullable().optional(),
  sourceClosed: z.object({canShow: z.boolean()}).optional()
    .describe('Only in the management catalog: the source of the project closed the field. It can be shown again while no connection manages it.'),
  rulesUnconfirmed: z.literal(true).optional()
    .describe('Only in the management catalog: workflow rules that came with an archive or a template wait for an administrator to confirm this field.'),
});

export const customFieldContextSchema = z.object({name: nameSchema, ...contextFields}).strict();
export const customFieldContextPatchSchema = customFieldContextSchema.partial().extend({
  projectIds: optionalWithoutDefault(customFieldContextSchema.shape.projectIds),
  typeIds: optionalWithoutDefault(customFieldContextSchema.shape.typeIds),
  options: optionalWithoutDefault(customFieldContextSchema.shape.options),
}).refine((value) => Object.keys(value).length > 0);
export type CustomFieldContext = Omit<z.infer<typeof customFieldContextSchema>, 'options'> & {
  id: string;
  options: CustomFieldOption[];
};

export const customFieldRuleSchema = z.object({
  fieldId: uuid,
  hidden: z.boolean().default(false),
  required: z.boolean().optional(),
  renderer: z.enum(['plain', 'rich']).optional(),
  description: description.optional(),
}).strict().refine((rule) => !rule.hidden || !rule.required);
export const customFieldConfigurationSchema = z.object({
  name: nameSchema,
  description: description.default(''),
  rules: z.array(customFieldRuleSchema).max(500).default([]),
}).strict();
export const customFieldSchemeSchema = z.object({
  name: nameSchema,
  description: description.default(''),
  defaultConfigurationId: uuid,
  mappings: z.array(z.object({typeId: uuid, configurationId: uuid}).strict()).max(150).default([]),
}).strict();
export const customFieldSchemeAssignmentSchema = z.object({schemeId: uuid.nullable()}).strict();
export type CustomFieldConfiguration = z.infer<typeof customFieldConfigurationSchema> & {id: string};
export type CustomFieldScheme = z.infer<typeof customFieldSchemeSchema> & {id: string};

export const customFieldTransferRequestSchema = z.discriminatedUnion('operation', [
  z.object({operation: z.literal('delete-field')}).strict(),
  z.object({operation: z.literal('delete-option'), contextId: uuid.optional(), optionId: uuid, targetId: uuid.nullable()}).strict(),
  z.object({operation: z.literal('delete-context'), contextId: uuid, targetId: uuid.nullable()}).strict(),
]);
export const customFieldTransferSchema = z.object({
  id: idSchema,
  fieldId: idSchema,
  state: z.enum(['queued','running','completed','failed']),
  total: taskcupNumber().int().nonnegative().nullable(),
  processed: taskcupNumber().int().nonnegative().nullable(),
  errorCode: z.literal('CUSTOMFIELD_TRANSFER_BATCH_FAILED').nullable(),
}).strict();
export type CustomFieldTransferRequest = z.infer<typeof customFieldTransferRequestSchema>;
export type CustomFieldTransfer = z.infer<typeof customFieldTransferSchema>;
