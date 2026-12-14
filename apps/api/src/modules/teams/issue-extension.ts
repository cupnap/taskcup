import {idSchema, tokenAllows, type Actor, type IssueSummary, type TeamOption} from '@taskcup/shared';
import type {AccessService, Transaction} from '../../core';
import {registerIssueExtension} from '../issues';
import {missingTeam, requireTeamDirectory, teamDirectoryVisible} from './service';

type Connection = Transaction['client'];
const schema = idSchema.nullable().describe('Team UUID, or null to clear the Team field');

async function setTeam(
  client: Connection, issue: IssueSummary, id: string | null, actor: Actor, access: AccessService,
) {
  if (!await access.can(actor, 'teams.view', {}, client, 'read')) throw missingTeam();
  await requireTeamDirectory(client,actor);
  const {rows: [previous]} = await client.query<{team_id: string | null}>('SELECT team_id FROM issues WHERE id=$1', [issue.id]);
  if (previous!.team_id === id) return undefined;
  if (id) {
    const {rowCount} = await client.query('SELECT 1 FROM teams WHERE id=$1 AND archived_at IS NULL FOR SHARE', [id]);
    if (!rowCount) throw missingTeam();
  }
  await client.query('UPDATE issues SET team_id=$2 WHERE id=$1', [issue.id,id]);
  return {before: previous!.team_id, after: id};
}

registerIssueExtension({
  key: 'team',
  create: {
    schema: schema.optional(),
    async save({client}, issue, id, actor, access) {
      if (id !== undefined && id !== null) await setTeam(client,issue,id,actor,access);
    },
  },
  update: {
    schema,
    screenFields: () => ['team'],
    save: ({client},issue,id,actor,_context,access) => setTeam(client,issue,id,actor,access),
  },
  history: {
    labelKey: 'teams.field',
    visibleTo: (actor, bindActorId) => tokenAllows(actor,'teams.view',false) ? teamDirectoryVisible(bindActorId()) : 'false',
    async format(values, {client}) {
      const ids = [...new Set(values.flatMap(value => idSchema.safeParse(value).success ? [value as string] : []))];
      if (!ids.length) return values.map(() => null);
      const {rows} = await client.query<{id: string; name: string}>(
        'SELECT id,name FROM teams WHERE id=ANY($1::uuid[]) AND archived_at IS NULL', [ids]);
      const names = new Map(rows.map(row => [row.id,row.name]));
      return values.map(value => typeof value === 'string' ? names.get(value) ?? null : null);
    },
  },
  async present(issues, actor, client, access) {
    if (!await access.can(actor, 'teams.view', {}, client, 'read')) return new Map();
    const {rows} = await client.query<{issue_id: string; team: TeamOption | null}>(
      `SELECT i.id AS issue_id,
        CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_build_object('id',t.id,
          'name',CASE WHEN t.archived_at IS NULL THEN t.name ELSE '' END,'archived',t.archived_at IS NOT NULL) END AS team
        FROM issues i LEFT JOIN teams t ON t.id=i.team_id
        WHERE i.id=ANY($1::uuid[]) AND ${teamDirectoryVisible('$2')}`,
      [issues.map(issue => issue.id), actor.id],
    );
    return new Map(rows.map(row => [row.issue_id,row.team]));
  },
});
