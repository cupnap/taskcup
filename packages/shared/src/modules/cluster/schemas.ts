import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema} from '../../common';
import {observabilityHealthSchema, observabilityJobSchema, observabilityRuntimeSchema} from '../observability/schemas';

export const clusterNodeStateSchema = z.enum(['ready','degraded','draining','stopped','unreachable']);
const count = taskcupNumber().int().nonnegative();
export const clusterNodeDiagnosticsSchema = z.object({
  requests:count,serverErrors:count,inFlight:count,
  databaseLatencyMs:taskcupNumber().nonnegative().nullable(),
  pools:observabilityHealthSchema.shape.pools,
  runtime:observabilityRuntimeSchema,
  jobs:z.array(observabilityJobSchema),
});
export const clusterStatusSchema = z.object({
  sampledAt:z.string().check(dateTimeCheck),
  database:z.object({major:taskcupNumber().int(),writable:z.boolean()}),
  nodes:z.array(z.object({
    id:idSchema, release:z.string(), state:clusterNodeStateSchema,
    startedAt:z.string().check(dateTimeCheck), lastSeenAt:z.string().check(dateTimeCheck),
    diagnostics:clusterNodeDiagnosticsSchema.nullable(),
  })),
  leaders:z.array(z.object({name:z.string(),nodeId:idSchema,expiresAt:z.string().check(dateTimeCheck)})),
});

export type ClusterStatus = z.infer<typeof clusterStatusSchema>;
export type ClusterNodeDiagnostics = z.infer<typeof clusterNodeDiagnosticsSchema>;
export const observabilityClusterHealthSchema = observabilityHealthSchema.extend(clusterStatusSchema.pick({
  nodes:true,leaders:true,
}).shape);
export type ObservabilityClusterHealth = z.infer<typeof observabilityClusterHealthSchema>;
