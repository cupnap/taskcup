import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';
import {dateTimeCheck} from '../../validation';
import {queryExportSchema} from '../query/saved';

export const exportFormatSchema = z.enum([
  'csv', 'excel-csv', 'xlsx', 'docx', 'xml', 'json', 'rss', 'rss-comments', 'html', 'print-list', 'print-details', 'pdf', 'pdf-details',
]);
export type ExportFormat = z.infer<typeof exportFormatSchema>;
export const exportMedia = {
  csv: {type: 'text/csv', extension: 'csv'},
  'excel-csv': {type: 'text/csv', extension: 'csv'},
  xlsx: {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx'},
  docx: {type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', extension: 'docx'},
  xml: {type: 'application/xml', extension: 'xml'},
  json: {type: 'application/json', extension: 'json'},
  rss: {type: 'application/rss+xml', extension: 'rss'},
  'rss-comments': {type: 'application/rss+xml', extension: 'rss'},
  html: {type: 'text/html', extension: 'html'},
  'print-list': {type: 'text/html', extension: 'html'},
  'print-details': {type: 'text/html', extension: 'html'},
  pdf: {type: 'application/pdf', extension: 'pdf'},
  'pdf-details': {type: 'application/pdf', extension: 'pdf'},
} as const satisfies Record<ExportFormat, {type: string; extension: string}>;
export const searchExportSchema = queryExportSchema.extend({
  q: queryExportSchema.shape.q.removeDefault().optional(),
  columns: queryExportSchema.shape.columns.unwrap().optional(),
  format: exportFormatSchema.default('csv'),
  fields: z.enum(['current', 'all']).optional(),
});
export const issueExportJsonSchema = z.object({
  scope: z.enum(['full', 'partial']),
  issues: z.array(taskcupRecord(z.string(), taskcupUnion([z.string(), taskcupNumber(), z.array(z.string()), z.null()]))),
}).strict();
export const issueExportSchema = z.object({
  format: z.enum(['xml', 'docx', 'print-details', 'pdf']).default('print-details'),
}).strict();
export const exportSettingsSchema = z.object({
  maxRows: taskcupNumber().int().min(1).max(200_000),
  maxFilesPerOwner: taskcupNumber().int().min(1).max(100),
  maxBytesPerOwner: taskcupNumber().int().min(1).max(1024 ** 4),
  version: taskcupNumber().int().positive(),
}).strict();
export type ExportSettings = z.infer<typeof exportSettingsSchema>;
export const exportSettingsPatchSchema = exportSettingsSchema.partial({maxFilesPerOwner: true, maxBytesPerOwner: true});
export type ExportSettingsPatch = z.infer<typeof exportSettingsPatchSchema>;

export const issueExportJobSchema = z.object({
  id: idSchema,
  format: exportFormatSchema,
  state: z.enum(['queued', 'running', 'completed', 'cancelled', 'failed']),
  total: taskcupNumber().int().nonnegative().nullable(),
  processed: taskcupNumber().int().nonnegative(),
  createdAt: z.string().check(dateTimeCheck),
  expiresAt: z.string().check(dateTimeCheck).nullable(),
  downloadUrl: z.string().nullable(),
  errorCode: z.string().nullable(),
}).strict();
export type IssueExportJob = z.infer<typeof issueExportJobSchema>;
export type SearchExportInput = z.infer<typeof searchExportSchema>;
