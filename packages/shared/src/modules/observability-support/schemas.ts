import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { observabilityLogComponentSchema } from '../observability/schemas';

export const observabilityCpuRequestSchema = z.object({
  durationMs:taskcupNumber().int().min(100).max(2000).default(1000),
}).strict();

export const observabilityCpuGroupSchema = z.enum([
  'taskcup','dependency','runtime','compiler','garbageCollector','idle','other',
]);

export const observabilityCpuProfileSchema = z.object({
  durationMs:taskcupNumber().nonnegative(),
  samples:taskcupNumber().int().nonnegative(),
  groups:z.array(z.object({
    name:observabilityCpuGroupSchema,
    samples:taskcupNumber().int().nonnegative(),
  })),
});

export const observabilityLogQuerySchema = z.object({
  component:observabilityLogComponentSchema.optional(),
}).strict();

export const observabilityLogPatternSchema = z.enum([
  'databaseConnection','databaseConflict','databaseTimeout','serviceUnavailable','serverError','error','warning',
]);

export const observabilityLogAnalysisSchema = z.object({
  inspected:taskcupNumber().int().nonnegative(),
  patterns:z.array(z.object({
    component:observabilityLogComponentSchema,
    pattern:observabilityLogPatternSchema,
    count:taskcupNumber().int().positive(),
    lastSeenAt:z.string().check(dateTimeCheck),
  })),
});

export type ObservabilityCpuProfile = z.infer<typeof observabilityCpuProfileSchema>;
export type ObservabilityLogAnalysis = z.infer<typeof observabilityLogAnalysisSchema>;
export type ObservabilityLogPattern = z.infer<typeof observabilityLogPatternSchema>;
