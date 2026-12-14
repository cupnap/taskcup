import type {Action, Actor, DeliveredEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';

type IssueUpdateEvent = Extract<DeliveredEvent, {type: 'issue.updated'}>;
const issueFieldActions = new Map<string, Action>([
  ['components', 'components.view'], ['category', 'categories.view'], ['goals', 'goals.view'],
]);

export async function readableIssueUpdate(access: AccessService, client: Pick<PoolClient,'query'>, actor: Actor, event: IssueUpdateEvent) {
  const {fieldProjects, fields, ...payload} = event.payload;
  const omitted = new Set<string>();
  for (const [field, action] of issueFieldActions)
    if (fields.includes(field) && !await access.can(actor, action, {projectId: payload.projectId}, undefined, 'read'))
      omitted.add(field);
  const affected = Object.entries(fieldProjects ?? {}).filter(([field]) => fields.includes(field) && !omitted.has(field));
  if (affected.length) {
    const targets = [...new Set(affected.flatMap(([, ids]) => ids))];
    const scope = access.accessibleProjects(actor, 'project.view', 'read');
    const {rows} = await client.query<{id: string; actions: string[]}>(
      `SELECT id,coalesce("readActions",actions) AS actions FROM (${scope.sql}) projects
       WHERE id=ANY($${scope.values.length + 1}::uuid[])`, [...scope.values, targets],
    );
    const grants = new Map(rows.map(({id, actions}) => [id, actions]));
    for (const [field, ids] of affected) {
      const action = issueFieldActions.get(field) ?? 'project.view';
      if (!ids.some(id => grants.get(id)?.includes(action))) omitted.add(field);
    }
  }
  const readable = fields.filter(field => !omitted.has(field));
  if (readable.length) return {...event, payload: {...payload, fields: readable}};
}
