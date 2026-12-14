import {planDraftBatchSchema, type Plan, type PlanDraftBatch, type PlanScenario} from '@taskcup/shared';
import {send} from '../../client';
import {planUrl} from './PlanSettings';

export const scenarioPath = (planId: string, scenarioId: string) => planUrl(planId) + '/scenarios/' + encodeURIComponent(scenarioId);
export const draftPath = (planId: string, scenarioId: string) => scenarioPath(planId,scenarioId) + '/drafts';
export const scenarioParams = (scenarioId: string) => '?' + new URLSearchParams({scenarioId});
export type Edit = PlanDraftBatch['edits'][number];
export const stage = (plan: Plan, scenario: PlanScenario, edits: Edit[]) =>
  send<PlanScenario>(draftPath(plan.id,scenario.id),'POST',planDraftBatchSchema,{version:scenario.version,edits});
