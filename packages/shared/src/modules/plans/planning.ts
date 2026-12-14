import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema,nameSchema} from '../../common';
import {startDateSchema} from '../issue-extras/schemas';
import {planVersionSchema} from './definitions';

const name = nameSchema.regex(/^[^\p{Cs}]*$/u);
const day = startDateSchema.unwrap();
const requiredDay = z.string().date().refine(value => !value.startsWith('0000'));
const amount = taskcupNumber().min(0).max(1000000);
const uuid = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const uniqueAssignments = (ids: string[]) => new Set(ids).size === ids.length;
const assignments = uuid.array().refine(uniqueAssignments).optional();

export const planTeamSchema = z.object({
  id:uuid, name, teamId:uuid.nullable(), boardId:uuid.nullable(), issueIds:assignments,
  unit:z.enum(['points','hours']), capacity:amount, members:taskcupNumber().int().min(1).max(10000),
  iterationDays:taskcupNumber().int().min(1).max(365),
}).strict();
export const planIterationSchema = z.object({
  id:uuid, teamId:uuid, sprintId:uuid.nullable(), name, start:requiredDay, end:requiredDay, capacity:amount.nullable(),
}).strict().refine(({start,end}) => start <= end, 'Iteration start must be on or before its end');
export const planAllocationSchema = z.object({
  id:uuid, iterationId:uuid, personId:uuid, kind:z.enum(['epic','leave','ktlo']), issueId:uuid.nullable(),
  unit:z.enum(['hours','days','percent']), amount:amount.positive(),
}).strict().refine(value => (value.kind === 'epic') === Boolean(value.issueId) &&
  (value.unit !== 'percent' || value.amount <= 100), 'Invalid capacity allocation');
const release = z.object({
  id:uuid, name, start:day.nullable(), end:day.nullable(), issueIds:assignments,
  versionIds:uuid.array(),
}).strict();
const validRelease = ({start,end,versionIds}:z.infer<typeof release>) =>
  (!start || !end || start <= end) && uniqueAssignments(versionIds);
export const planReleaseSchema = release.refine(validRelease,'Invalid release dates or duplicate project versions');

const snapshot = z.object({
  version:planVersionSchema, teams:planTeamSchema.array(), iterations:planIterationSchema.array(),
  allocations:planAllocationSchema.array(), releases:planReleaseSchema.array(),
}).strict();

type Identified = {id:string};
function unique(rows: readonly Identified[]) {
  return new Set(rows.map(({id}) => id.toLowerCase())).size === rows.length;
}

const removedLinks = z.object({parentId:uuid,ids:uuid.array().min(1).refine(uniqueAssignments)}).strict().array().optional();
const removals = z.object({
  teams:assignments, iterations:assignments, allocations:assignments, releases:assignments,
  teamIssues:removedLinks, releaseIssues:removedLinks, releaseVersions:removedLinks,
}).strict().describe('IDs to remove from the plan. For links, parentId identifies the plan team or release. '
  + 'Only currently visible rows and links can be removed. Removing a parent also removes its children.');

export const planPlanningInputSchema = snapshot.extend({removed:removals.optional()})
  .describe('Add or update the submitted resources at this plan version. Omitted rows, issue assignments and project versions '
    + 'are retained unless explicitly removed. Assigning an issue to a team moves it from its previous team.')
  .superRefine(({teams,iterations,allocations,releases,removed}, context) => {
    const collections = {teams,iterations,allocations,releases};
    for (const path of ['teams','iterations','allocations','releases'] as const) {
      const rows = collections[path];
      if (!unique(rows)) context.addIssue({code:'custom',path:[path],message:'Identifiers must be unique'});
      const deleted = new Set(removed?.[path]);
      if (rows.some(row => deleted.has(row.id)))
        context.addIssue({code:'custom',path:['removed',path],message:'A resource cannot be updated and removed together'});
    }
    const teamIds = new Set(teams.map(({id}) => id.toLowerCase()));
    const assigned = teams.flatMap(({issueIds}) => issueIds ?? []);
    if (new Set(assigned).size !== assigned.length)
      context.addIssue({code:'custom',path:['teams'],message:'A work item can be assigned to one plan team'});
    const iterationIds = new Set(iterations.map(({id}) => id.toLowerCase()));
    if (iterations.some(({teamId}) => !teamIds.has(teamId.toLowerCase())))
      context.addIssue({code:'custom',path:['iterations'],message:'Iteration must reference a plan team'});
    if (allocations.some(({iterationId}) => !iterationIds.has(iterationId.toLowerCase())))
      context.addIssue({code:'custom',path:['allocations'],message:'Allocation must reference a plan iteration'});
  });
export const planPlanningSchema = snapshot.extend({
  canManage:z.boolean(),
  people:z.array(z.object({id:idSchema,name:z.string()})).optional(),
  versions:z.array(z.object({
    id:idSchema,name:z.string(),projectKey:z.string(),start:startDateSchema,end:startDateSchema,released:z.boolean(),
  })).optional(),
});
export const planCapacitySchema = z.object({
  truncated:z.boolean(),
  iterations:z.array(z.object({
    id:idSchema, teamId:idSchema, capacity:amount, planned:taskcupNumber().nonnegative(), allocated:taskcupNumber().nonnegative(),
    unestimated:taskcupNumber().int().nonnegative(), unassignedIssues:taskcupNumber().int().nonnegative(), overloaded:z.boolean(),
    people:z.array(z.object({personId:idSchema, allocated:taskcupNumber().nonnegative(), available:taskcupNumber().nonnegative()})),
  })),
});
export const planScheduleRequestSchema = z.object({
  scenarioId:idSchema.optional(), start:requiredDay, overwrite:z.boolean().default(false),
  issueIds:idSchema.array().max(250).optional(),
}).strict();
export const planScheduleResultSchema = z.object({
  changes:z.array(z.object({
    issueId:idSchema, key:z.string(), revision:z.string(), patch:z.object({start:requiredDay,end:requiredDay}),
  })),
  unscheduled:z.array(z.object({
    issueId:idSchema, key:z.string(), reason:z.enum(['cycle','capacity','dependency','dependencyDates','dueDate','noEstimate']),
  })),
  truncated:z.boolean(),
});

export type PlanPlanningInput = z.infer<typeof planPlanningInputSchema>;
export type PlanPlanning = z.infer<typeof planPlanningSchema>;
export type PlanTeam = z.infer<typeof planTeamSchema>;
export type PlanIteration = z.infer<typeof planIterationSchema>;
export type PlanAllocation = z.infer<typeof planAllocationSchema>;
export type PlanRelease = z.infer<typeof planReleaseSchema>;
export type PlanCapacity = z.infer<typeof planCapacitySchema>;
export type PlanScheduleRequest = z.infer<typeof planScheduleRequestSchema>;
export type PlanScheduleResult = z.infer<typeof planScheduleResultSchema>;
