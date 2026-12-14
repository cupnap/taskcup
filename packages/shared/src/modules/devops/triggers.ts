import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema } from '../../common';

export const developmentSignalNames = [
  'devops.branch.created','devops.commit.created','devops.pull-request.opened','devops.pull-request.updated',
  'devops.pull-request.merged','devops.pull-request.declined','devops.build.successful','devops.build.failed',
  'devops.deployment.in_progress','devops.deployment.successful','devops.deployment.failed','devops.deployment.rolled_back',
] as const;
export const developmentSignalSchema = z.enum(developmentSignalNames);
export type DevelopmentSignalName = z.infer<typeof developmentSignalSchema>;

const statusId = taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
export const devopsTransitionRuleSchema = z.object({
  event:developmentSignalSchema,fromStatusId:statusId,toStatusId:statusId,
}).strict().refine(rule=>rule.fromStatusId!==rule.toStatusId,'The target must differ from the source status');
export const devopsTransitionRulesSchema = z.object({
  version:taskcupNumber().int().nonnegative().max(2147483646),
  rules:z.array(devopsTransitionRuleSchema).max(40).refine(items =>
    new Set(items.map(rule=>rule.event+rule.fromStatusId)).size===items.length,'Duplicate event and source status'),
}).strict();
export type DevopsTransitionRules = z.infer<typeof devopsTransitionRulesSchema>;
