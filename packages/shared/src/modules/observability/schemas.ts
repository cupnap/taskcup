import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { idSchema, pageSchema } from '../../common';

const instant = z.string().check(dateTimeCheck);
const count = taskcupNumber().int().nonnegative();
const duration = taskcupNumber().nonnegative();
export const isObservabilityEvent = (type: string) => type.startsWith('observability.');
export const observabilityCheckNameSchema = z.enum([
  'database','databaseWritable','databaseClock','databasePool','tqlPool','searchIndex','eventLoop','memory','outbox','webhooks','mail','vcs',
]);
export const observabilityAlertSeveritySchema = z.enum(['warning','critical']);
export const observabilityAlertEventStateSchema = z.enum(['open','severityChanged','acknowledged','resolved']);
export const observabilityCheckSchema = z.object({name:observabilityCheckNameSchema, state:z.enum(['ok','warning','critical','unknown'])});
const pool = z.object({name:z.enum(['database','tql']), size:count, used:count, idle:count, waiting:count, capacity:count});
const queue = z.object({name:z.enum(['outbox','webhooks','mail','vcs']), pending:count, oldestSeconds:duration, failed:count});
export const observabilityRuntimeSchema = z.object({uptimeSeconds:duration,eventLoopDelaySeconds:duration,
  rssBytes:count,heapUsedBytes:count,heapLimitBytes:count,cpuUserSeconds:duration,cpuSystemSeconds:duration});
export const observabilityHealthSchema = z.object({sampledAt:instant, checks:z.array(observabilityCheckSchema),
  pools:z.array(pool),queues:z.array(queue), runtime:observabilityRuntimeSchema, requests:count, serverErrors:count});
const componentStatus = z.enum(['operational','degraded','outage','unknown']);
export const observabilityPublicStatusSchema = z.object({status:componentStatus, checkedAt:instant,
}).strict();
export const observabilityAlertSchema = z.object({id:idSchema,check:observabilityCheckNameSchema,severity:observabilityAlertSeveritySchema,
  openedAt:instant,acknowledgedAt:instant.nullable(),resolvedAt:instant.nullable()});
export const observabilityAlertQuerySchema = pageSchema.extend({state:z.enum(['open','acknowledged','resolved']).optional()});
export const observabilityLogComponentSchema = z.enum(['application','http','database','outbox','tql','deliveries']);
export const observabilityLogLevelSchema = z.object({component:observabilityLogComponentSchema,level:z.enum(['error','warn','info','debug','off'])}).strict();
export const observabilityJobSchema = z.object({name:z.string(),state:z.enum(['scheduled','running','failed','idle']),
  nextRunAt:instant.nullable(),lastStartedAt:instant.nullable(),lastFinishedAt:instant.nullable()});
export const observabilityProfileSchema = z.object({runtime:observabilityRuntimeSchema,
  resources:z.array(z.object({name:z.string(),count})), http:z.array(z.object({route:z.string(),method:z.string(),count,errors:count,totalSeconds:duration}))});

export const observabilityExportStateSchema = z.enum(['queued','running','completed','cancelled','failed']);
export const observabilityExportRequestSchema = z.object({projectIds:z.array(idSchema).max(100).refine(ids=>new Set(ids.map(id=>id.toLowerCase())).size===ids.length).optional(),
  since:instant.optional(),runAt:instant.optional()}).strict();
export const observabilityExportSchema = z.object({id:idSchema,state:observabilityExportStateSchema,projectCount:count,
  since:instant.nullable(),scheduledAt:instant,createdAt:instant,startedAt:instant.nullable(),finishedAt:instant.nullable(),
  rowCount:count,failure:z.enum(['access','limit','processing']).nullable()});
export const observabilityExportQuerySchema = pageSchema.extend({state:observabilityExportStateSchema.optional()});
export type ObservabilityHealth = z.infer<typeof observabilityHealthSchema>;
export type ObservabilityCheckName = z.infer<typeof observabilityCheckNameSchema>;
export type ObservabilityPublicStatus = z.infer<typeof observabilityPublicStatusSchema>;
export type ObservabilityAlert = z.infer<typeof observabilityAlertSchema>;
export type ObservabilityLogLevel = z.infer<typeof observabilityLogLevelSchema>;
export type ObservabilityJob = z.infer<typeof observabilityJobSchema>;
export type ObservabilityProfile = z.infer<typeof observabilityProfileSchema>;
export type ObservabilityExport = z.infer<typeof observabilityExportSchema>;
