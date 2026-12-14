import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema, nameSchema} from '../../common';
import {localeSchema} from '../localization/schemas';

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const name = nameSchema.regex(/^[^\p{Cc}\p{Cs}]+$/u);
const description = z.string().trim().max(2000).regex(/^[^\0\p{Cs}]*$/u);
const position = taskcupNumber().int().min(1).max(1_000_000);
const icon = z.string().max(32).regex(/^[a-z][a-z0-9-]*$/).nullable();
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable();
const version = taskcupNumber().int().min(1).max(2_147_483_646);
const identity = {id, name, version};
const migrationId = id.optional();
export const issueConstantTranslationsSchema = taskcupRecord(localeSchema,
  z.object({name: name.optional(), description: description.optional()}).strict()
    .refine(translation => translation.name !== undefined || translation.description !== undefined));
export type IssueConstantTranslations = z.infer<typeof issueConstantTranslationsSchema>;
const catalogue = z.object({
  name, description: description.default(''), position: position.optional(), translations: issueConstantTranslationsSchema.optional(),
}).strict();

export const issueConfigTypeInput = catalogue.extend({
  level: z.enum(['standard', 'subtask', 'epic']),
  icon: icon.default(null),
});
export const issueConfigPriorityInput = catalogue.extend({
  icon: icon.default(null), color: color.default(null), isDefault: z.boolean().default(false),
});
export const issueConfigResolutionInput = catalogue.extend({isDefault: z.boolean().default(false)});
export const issueConfigLinkBaseInput = z.object({
  name, outward: name, inward: name, symmetric: z.boolean().default(false),
}).strict();
export const issueConfigLinkInput = issueConfigLinkBaseInput.refine(input => !input.symmetric || input.outward === input.inward,
  {message: 'Symmetric links need the same label in both directions', path: ['inward']});
const schemeMembers = z.array(id).min(1).max(150).refine(values => new Set(values).size === values.length,
  'Scheme members must be unique');
const replacementMap = taskcupRecord(id, id).refine(values => Object.keys(values).length <= 150);
const replacements = replacementMap.default({});
const statusReplacements = taskcupRecord(id, replacementMap).refine(values => Object.keys(values).length <= 150).default({});
const schemeWorkflow = z.object({initialStatusId: id, statusIds: z.array(id)});
export const issueConfigSchemeInput = z.object({
  name, description: description.default(''), memberIds: schemeMembers, defaultId: id, replacements, statusReplacements,
}).strict();
export const issueConfigKindSchema = z.enum([
  'types','priorities','resolutions','link-types','type-schemes','priority-schemes',
]);
export const issueConfigSchemeKindSchema = z.enum(['type-schemes', 'priority-schemes']);

const storedCatalogue = {...identity, description, position, translations: issueConstantTranslationsSchema.optional()};
export const issueConfigTypeSchema = z.object({...storedCatalogue, level: issueConfigTypeInput.shape.level, icon});
export const issueConfigPrioritySchema = z.object({...storedCatalogue, icon, color, isDefault: z.boolean()});
export const issueConfigResolutionSchema = z.object({...storedCatalogue, isDefault: z.boolean(), legacyKey: z.string().nullable()});
export const issueConfigLinkSchema = z.object({
  ...identity, outward: name, inward: name, outwardKey: z.string(), inwardKey: z.string(), symmetric: z.boolean(),
});
export const issueConfigSchemeSchema = z.object({
  ...identity, migrationId, description, memberIds: z.array(id), defaultId: id, systemDefault: z.boolean(), projectCount: taskcupNumber().int(),
});
export const issueConfigEntrySchema = taskcupUnion([
  issueConfigTypeSchema, issueConfigPrioritySchema, issueConfigResolutionSchema,
  issueConfigLinkSchema, issueConfigSchemeSchema,
]);
export const issueConfigProjectUpdateSchema = z.object({
  version: version.optional(), typeSchemeId: id, prioritySchemeId: id, typeReplacements: replacements, priorityReplacements: replacements,
  statusReplacements,
}).strict();
export const issueConfigProjectSchema = z.object({
  id, version, migrationId, typeSchemeId: id, prioritySchemeId: id,
  typeSchemes: z.array(issueConfigSchemeSchema.omit({projectCount: true})),
  prioritySchemes: z.array(issueConfigSchemeSchema.omit({projectCount: true})),
  types: z.array(issueConfigTypeSchema.pick({id: true, name: true, level: true})),
  priorities: z.array(issueConfigPrioritySchema.pick({id: true, name: true})),
  workflowStatuses: z.array(z.object({id, name})),
  defaultWorkflow: schemeWorkflow,
  typeWorkflows: taskcupRecord(id, schemeWorkflow),
});
export const issueConfigDirectionSchema = z.object({
  key: z.string(), label: z.string(), legacyLabel: z.boolean(),
});

export type IssueConfigKind = z.infer<typeof issueConfigKindSchema>;
export type IssueConfigSchemeKind = z.infer<typeof issueConfigSchemeKindSchema>;
export type IssueConfigType = z.infer<typeof issueConfigTypeSchema>;
export type IssueConfigPriority = z.infer<typeof issueConfigPrioritySchema>;
export type IssueConfigResolution = z.infer<typeof issueConfigResolutionSchema>;
export type IssueConfigLink = z.infer<typeof issueConfigLinkSchema>;
export type IssueConfigScheme = z.infer<typeof issueConfigSchemeSchema>;
export type IssueConfigProject = z.infer<typeof issueConfigProjectSchema>;
export type IssueConfigProjectUpdate = z.infer<typeof issueConfigProjectUpdateSchema>;
export type IssueConfigDirection = z.infer<typeof issueConfigDirectionSchema>;
export type IssueConfigEntry = z.infer<typeof issueConfigEntrySchema>;

export const issueConfigMigrationRefSchema = z.object({migrationId: id});
export const issueConfigMigrationSchema = z.object({
  id, state: z.enum(['queued', 'running', 'completed', 'failed']),
  processed: taskcupNumber().int().nonnegative(), total: taskcupNumber().int().positive(),
  errorCode: z.literal('ISSUE_CONFIG_BATCH_FAILED').nullable(),
});
export type IssueConfigMigration = z.infer<typeof issueConfigMigrationSchema>;
