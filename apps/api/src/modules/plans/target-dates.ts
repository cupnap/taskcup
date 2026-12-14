import {planTargetDatePatchSchema, type PlanTargetDatePatch, type PlanTargetDates} from '@taskcup/shared';
import {ApiError, type Transaction} from '../../core';
import {registerIssueExtension} from '../issues';
import {registerQueryField} from '../query';

const dateFields = 'target_start::text AS start,target_end::text AS "end"';

async function writeDates(client: Transaction['client'], id: string, patch: PlanTargetDatePatch) {
  const {rows: [before]} = await client.query<PlanTargetDates>(
    `SELECT ${dateFields} FROM issues WHERE id=$1`, [id],
  );
  if (patch.expected && (patch.expected.start !== before!.start || patch.expected.end !== before!.end))
    throw new ApiError(409, 'CONFLICT', 'The target dates have changed. Reload the issue and try again.');
  const after = {
    start: patch.start === undefined ? before!.start : patch.start,
    end: patch.end === undefined ? before!.end : patch.end,
  };
  if (after.start && after.end && after.start > after.end)
    throw new ApiError(400, 'INVALID_INPUT', 'Target start must be on or before target end');
  if (before!.start === after.start && before!.end === after.end) return [];
  await client.query('UPDATE issues SET target_start=$2,target_end=$3 WHERE id=$1', [id,after.start,after.end]);
  return (['start','end'] as const).flatMap(key => before![key] === after[key] ? [] : [{
    field: key === 'start' ? 'targetStart' : 'targetEnd',
    before: before![key], after: after[key],
  }]);
}

registerIssueExtension({
  key: 'targetDates',
  create: {
    schema: planTargetDatePatchSchema.optional(),
    async save({client}, issue, input) {
      if (input) await writeDates(client, issue.id, input);
    },
  },
  update: {
    schema: planTargetDatePatchSchema,
    save: ({client}, issue, input) => writeDates(client, issue.id, input),
  },
  readExpression: `CASE WHEN i.target_start IS NOT NULL OR i.target_end IS NOT NULL
    THEN jsonb_build_object('start',i.target_start::text,'end',i.target_end::text) END`,
  async present(issues, _actor, client) {
    const {rows} = await client.query<PlanTargetDates & {id: string}>(
      `SELECT id,${dateFields} FROM issues WHERE id=ANY($1::uuid[])
       AND (target_start IS NOT NULL OR target_end IS NOT NULL)`, [issues.map(({id}) => id)],
    );
    return new Map(rows.map(({id,start,end}) => [id,{start,end}]));
  },
});

for (const [key,label,column] of [
  ['targetStart','Target start','i.target_start'], ['targetEnd','Target end','i.target_end'],
] as const) {
  registerIssueExtension({key,history:{labelKey:'plans.' + key}});
  for (const name of [key,label]) registerQueryField(name, {
    kind: 'date', expression: column, countPageMatches: true, history: {key}, column: {expression: column, date:'day'},
  });
}
