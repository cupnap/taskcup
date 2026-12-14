import {
  issueExtraFieldsSchema, type Actor, type IssueChildProgress, type IssueExtraFields, type IssuePerson, type IssueSummary,
} from '@taskcup/shared';
import {ApiError, visibleIssues} from '../../core';
import {registerIssueExtension, type IssueConnection, type IssueExtension} from '../issues';

const columns = {
  startDate: 'start_date', environment: 'environment',
  epicName: 'epic_name', epicColor: 'epic_color', epicStatus: 'epic_status',
} as const;

type Field = keyof typeof columns;
type Snapshot = IssueExtraFields & {id: string; creator: IssuePerson; flagged: boolean};
const snapshots = new WeakMap<readonly IssueSummary[], Promise<Snapshot[]>>();

function presentField<T extends Exclude<keyof Snapshot, 'id'>>(key: T) {
  return async (issues: readonly IssueSummary[], _actor: Actor, client: IssueConnection) => {
    let snapshot = snapshots.get(issues);
    if (!snapshot) {
      snapshot = client.query<Snapshot>(`
        SELECT i.id, i.start_date::text AS "startDate", i.environment, i.flagged,
          CASE WHEN t.epic THEN i.epic_name END AS "epicName",
          CASE WHEN t.epic THEN i.epic_color END AS "epicColor",
          CASE WHEN t.epic THEN i.epic_status END AS "epicStatus",
          jsonb_build_object('id',creator.id,'name',creator.name) AS creator
        FROM issues i
        JOIN users creator ON creator.id=coalesce(i.creator_id,i.author_id) JOIN issue_types t ON t.id=i.type_id
        WHERE i.id=ANY($1::uuid[])`, [issues.map(({id}) => id)]).then(({rows}) => rows);
      snapshots.set(issues, snapshot);
    }
    const values = new Map<string, Snapshot[T]>();
    for (const row of await snapshot) if (row[key]) values.set(row.id, row[key]);
    return values;
  };
}

const presentProgress: NonNullable<IssueExtension['present']> = async (issues, actor, client, access) => {
  const ids = issues.filter((issue) => 'descriptionDocument' in issue).map(({id}) => id);
  if (!ids.length) return new Map<string, IssueChildProgress>();
  const visible = visibleIssues(access, actor);
  const {rows} = await client.query<IssueChildProgress & {parentId: string}>(`
    SELECT child.parent_id AS "parentId", count(*)::int AS total,
      count(*) FILTER (WHERE s.category='done')::int AS done
    FROM (${visible.sql}) child JOIN issue_statuses s ON s.id=child.status_id
    WHERE child.parent_id=ANY($${visible.values.length + 1}::uuid[])
    GROUP BY child.parent_id`, [...visible.values, ids]);
  return new Map(rows.map(({parentId, ...progress}) => [parentId, progress]));
};

function valueFor(issues: IssueSummary, key: Field, value: string | null) {
  if (key.startsWith('epic') && value !== null && !issues.type.epic)
    throw new ApiError(400, 'INVALID_INPUT', 'Epic fields are available on epics');
  return value === '' ? null : value;
}

function registerField<K extends Field>(key: K) {
  const schema = issueExtraFieldsSchema.shape[key];
  const column = columns[key];
  registerIssueExtension<string | null | undefined>({
    key,
    create: {
      schema,
      async save({client}, issue, value) {
        if (value == null || value === '') return;
        await client.query(`UPDATE issues SET ${column}=$2 WHERE id=$1`, [issue.id, valueFor(issue, key, value)]);
      },
    },
    update: {
      schema: schema.unwrap(),
      ...(key.startsWith('epic') && {
        onTypeChange: () => undefined,
        async onProjectMove({client}, issues) {
          const ids = issues.filter(issue=>!issue.type.epic).map(issue=>issue.id);
          if (!ids.length) return new Map();
          const {rows} = await client.query<{id:string;before:string}>(
            `UPDATE issues i SET ${column}=NULL FROM
               (SELECT id,${column}::text AS before FROM issues WHERE id=ANY($1::uuid[]) AND ${column} IS NOT NULL) old
             WHERE i.id=old.id RETURNING i.id,old.before`,[ids]);
          return new Map(rows.map(({id,before})=>[id,[{field:key,before,after:null}]]));
        },
      }),
      async save({client}, issue, value) {
        if (value === undefined && issue.type.epic) return;
        const after = valueFor(issue, key, value ?? null);
        const {rows: [row]} = await client.query<{value: string | null}>(
          `SELECT ${column}::text AS value FROM issues WHERE id=$1`, [issue.id],
        );
        const before = row?.value ?? null;
        if (before === after) return;
        await client.query(`UPDATE issues SET ${column}=$2 WHERE id=$1`, [issue.id, after]);
        return {before, after};
      },
    },
    history: {labelKey: 'issue-extras.' + key},
    present: presentField(key),
  });
}

export function registerExtraFields() {
  for (const field of Object.keys(columns) as Field[]) registerField(field);
  registerIssueExtension({key: 'creator', present: presentField('creator')});
  registerIssueExtension({key: 'flagged', history: {labelKey: 'issue-extras.flagged'}, present: presentField('flagged')});
  registerIssueExtension({key: 'childProgress', present: presentProgress});
}
