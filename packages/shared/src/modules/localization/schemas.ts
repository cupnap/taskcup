import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';
import {dateTimeCheck} from '../../validation';
import {validDatePattern} from './date-pattern';
import {localeSchema} from './locale';
import {systemFieldLabelKeys, type SystemFieldLabelKey} from './text';

export {localeDirection, localeSchema, matchLocale, localizedDateTimeFormat, supportedLocales, type AppLocale} from './locale';

const datePattern = z.string().max(120).regex(/^[^\u0000-\u001F\u202A-\u202E\u2066-\u2069]+$/u).refine(validDatePattern);
export const regionalFormatsSchema = z.object({
  dateFormat: z.enum(['locale', 'iso', 'dmy', 'mdy', 'ymd']),
  hourCycle: z.enum(['locale', 'h12', 'h23']),
  firstDayOfWeek: taskcupUnion([z.literal('locale'), taskcupNumber().int().min(0).max(6)]),
  datePattern: datePattern.optional(),
  timePattern: datePattern.optional(),
  dateTimePattern: datePattern.optional(),
  relativeDates: z.boolean().optional(),
}).strict();
export type RegionalFormats = z.infer<typeof regionalFormatsSchema>;
export const defaultRegionalFormats: RegionalFormats = {
  dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 'locale',
};
export const regionalFormatsVersionSchema = taskcupNumber().int().positive().max(2147483647);

export const systemFieldLabelsSchema = z.object({
  version: taskcupNumber().int().nonnegative().max(2147483646),
  labels: taskcupRecord(z.enum(systemFieldLabelKeys as [SystemFieldLabelKey, ...SystemFieldLabelKey[]]),
    z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\p{Cf}\p{Cs}{}]+$/u)),
}).strict();
export type SystemFieldLabels = z.infer<typeof systemFieldLabelsSchema>;

export const languagePackMaxBytes = 1_000_000;
const messageKey = z.string().max(160).regex(/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_:-]+(?:\/[A-Za-z0-9_:-]+)*)+$/);
const languagePackMessages = taskcupRecord(messageKey, z.string().min(1).max(8000).refine(
  message => message.trim().length > 0 && !/[\u0000\u202A-\u202E\u2066-\u2069]/u.test(message),
)).refine(messages => {
  const keys = Object.keys(messages);
  return keys.length > 0 && keys.length <= 10000;
});

export const languagePackSchema = z.object({locale: localeSchema, messages: languagePackMessages}).strict();
export const languagePackManifestSchema = z.object({
  version: regionalFormatsVersionSchema,
  installed: z.array(localeSchema),
}).strict();
export const languagePackDeleteSchema = z.object({version: regionalFormatsVersionSchema}).strict();
export const languagePackInstallSchema = languagePackDeleteSchema.extend({
  messages: languagePackMessages,
  allowProtected: z.boolean().optional(),
});
export const languagePackRollbackSchema = languagePackDeleteSchema.extend({
  revision: regionalFormatsVersionSchema,
  allowProtected: z.boolean().optional(),
});
export const languagePackRevisionSchema = z.object({
  revision: regionalFormatsVersionSchema,
  operation: z.enum(['install', 'remove', 'rollback']),
  actorId: idSchema.nullable(),
  recordedAt: z.string().check(dateTimeCheck),
  changedKeys: z.array(messageKey),
});
export type LanguagePack = z.infer<typeof languagePackSchema>;

export {weekStartFor} from './week';

export {compileIcuMessage, formatIcuMessage, packIcuPattern, type MessageFields} from './icu';
export {createNumericDateFormat, createRegionalFormatters, timeOptions} from './formats';
export {localizationKeys, localizationText, systemFieldAlias, systemFieldLabelKeys, type SystemFieldLabelKey} from './text';
export * from './search-index';
export {queryCursorRestartMessage} from './query-cursor';

export {defaultProjectName} from './text-defaults';

export {analyticsExportText} from './text-analytics';
export {formSurfaceText} from './text-form-surfaces';
export {securityAlertText} from './text-security-alerts';
export {issueExportText} from './text-issue-export';
export {issueExportColumnText} from './text-export-columns';
