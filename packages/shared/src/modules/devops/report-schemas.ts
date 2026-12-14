import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck, offsetDateTimeCheck, urlCheck} from '../../validation';
import { idSchema, pageSchema } from '../../common';
import { vcsDevelopmentKindSchema } from '../vcs/development';
import { devopsEnvironmentSchema, devopsEnvironmentTypeSchema, devopsProviderSchema } from './record-enums';

const day = z.string().date();
const reportDay = day.refine(value => value >= '0001-04-01');
const timestamp = z.string().check(dateTimeCheck);
const count = taskcupNumber().int().nonnegative();
const numberWithNoData = taskcupNumber().nonnegative().nullable();

export const devopsProjectCodeQuerySchema = pageSchema.extend({kind:vcsDevelopmentKindSchema.optional()});
export const devopsReportQuerySchema = z.object({week:reportDay.optional()}).strict();
export const devopsCycleQuerySchema = pageSchema.extend(devopsReportQuerySchema.shape);
export const devopsDeploymentReportQuerySchema = devopsCycleQuerySchema.extend({
  environment:devopsEnvironmentTypeSchema.optional(),
});
export const devopsReportWeekSchema = z.object({
  startDate:day,
  deployments:count,
  deploymentsByEnvironment:z.object({unmapped:count,development:count,testing:count,staging:count,production:count}).strict(),
  medianBatchSize:numberWithNoData,
  medianCycleSeconds:numberWithNoData,
  issueCount:count,
}).strict();
export const devopsReportsSchema = z.object({
  weeks:z.array(devopsReportWeekSchema),
  previousMedianCycleSeconds:numberWithNoData,
  previousMeanDeployments:numberWithNoData,
}).strict();
export const devopsReleaseReadinessSchema = z.object({
  visibleIssues:count,
  deployedIssues:count,
  undeliveredIssues:count,
  latestDeploymentAt:timestamp.nullable(),
}).strict();
export const devopsCycleIssueSchema = z.object({
  id:idSchema,key:z.string(),title:z.string(),firstCommitAt:timestamp,deployedAt:timestamp,cycleSeconds:taskcupNumber().nonnegative(),
}).strict();
export const devopsDeploymentReportItemSchema = z.object({
  id:idSchema,displayName:z.string(),pipelineId:z.string(),provider:devopsProviderSchema,
  environment:devopsEnvironmentSchema,lastUpdated:z.string().check(offsetDateTimeCheck),
  issueCount:count,url:z.string().check(urlCheck).nullable().optional(),
}).strict();
export const devopsDeploymentIssueSchema = z.object({
  id:idSchema,key:z.string(),title:z.string(),
}).strict();

export type DevopsReports = z.infer<typeof devopsReportsSchema>;
export type DevopsReleaseReadiness = z.infer<typeof devopsReleaseReadinessSchema>;
export type DevopsCycleIssue = z.infer<typeof devopsCycleIssueSchema>;
export type DevopsDeploymentReportItem = z.infer<typeof devopsDeploymentReportItemSchema>;
export type DevopsDeploymentIssue = z.infer<typeof devopsDeploymentIssueSchema>;
