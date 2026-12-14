import type {Pool} from 'pg';
import {businessQueryCounts, businessQueryValues} from './business-query-perf-fixture';
import {condition, quoted, type Scenario} from './query-registry-cases';

export const businessQueryFieldNames = ['issueCategory', 'goals', 'approvalStatus', 'approver'];

export async function businessQueryScenarios(pool: Pool, projectId: string): Promise<Scenario[]> {
  const {category, goals, approvalStatus, approver} = await businessQueryCounts(pool, projectId);
  const fields = {issueCategory: category, goals, approvalStatus, approver};
  const operands = {
    issueCategory: businessQueryValues.category.map(value => quoted(value)).join(', '),
    goals: businessQueryValues.goals.map(value => quoted(value)).join(', '),
    approvalStatus: 'pending, declined',
    approver: businessQueryValues.approver.map(value => quoted(value)).join(', '),
  };
  return (Object.keys(fields) as (keyof typeof fields)[]).map(field => {
    const {broad, negative, empty} = fields[field];
    const values = '(' + operands[field] + ')';
    return {field, broad: condition(field + ' IN ' + values, broad),
      negative: condition(field + ' NOT IN ' + values, negative), empty, sortable: true};
  });
}
