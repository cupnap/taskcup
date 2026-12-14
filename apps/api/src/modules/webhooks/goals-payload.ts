import type {Actor, StoredWebhookPayload} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {admitsHomeProjects,homeProjectVisibility} from '../goals';

type Connection = Pick<PoolClient,'query'>;
type WebhookObject = StoredWebhookPayload['objects'][number];

export async function homeProjectJournalFilter(access:AccessService,readers:readonly Actor[],params:unknown[],db:Connection) {
  let allHome = true;
  for (const actor of readers) allHome = allHome && admitsHomeProjects(actor) && await access.can(actor,'goals.home',{},db,'read');
  const home = allHome ? readers.map(actor =>
    homeProjectVisibility('p','$' + params.push(actor.id),'$' + params.push(actor.sysadmin)),
  ).join(' AND ') : 'FALSE';
  return `    WHEN d.event_type LIKE 'goals.home.%' THEN d.project_id IS NULL AND NOT EXISTS (
      SELECT FROM jsonb_array_elements(d.targets) target WHERE NOT EXISTS (
        SELECT FROM goal_home_projects p WHERE p.id=(target->>'homeProjectId')::uuid AND ${home}
      )
    )`;
}

export async function visibleHomeProjectObjects(db:Connection,readers:readonly Actor[],event:StoredWebhookPayload) {
  if (!readers.every(admitsHomeProjects)) return [];
  const projectId = (object: WebhookObject) => object.kind === 'home-project' ? object.id :
    object.kind === 'home-project-update' ? object.homeProjectId : undefined;
  const ids = event.objects.flatMap(object => projectId(object) ?? []);
  const params: unknown[] = [ids];
  const audience = readers.map(actor =>
    homeProjectVisibility('p','$' + params.push(actor.id),'$' + params.push(actor.sysadmin)),
  ).join(' AND ');
  const {rows} = await db.query<{id:string}>(
    `SELECT p.id FROM goal_home_projects p WHERE p.id=ANY($1::uuid[]) AND ${audience}`,params,
  );
  const allowed = new Set(rows.map(row => row.id));
  return event.objects.filter(object => allowed.has(projectId(object) ?? ''));
}
