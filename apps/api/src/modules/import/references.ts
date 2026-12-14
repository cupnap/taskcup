import type {Actor,ImportField} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import {selectablePerson} from '../../core/selectable-people';
import {readableFilterSharing} from '../query';

type Connection = Pick<PoolClient,'query'>;
type Person = {id:string;email:string;login:string};

export async function importPeople(access:AccessService,client:Connection,actor:Actor,projectId:string|null,
  reference?:string|readonly string[]) {
  const projectPeople = projectId ? access.draftIssuePeople({projectId,authorId:actor.id}) : undefined;
  const values:unknown[] = [...projectPeople?.values ?? []];
  values.push(reference === undefined ? null : (typeof reference === 'string' ? [reference] : reference).map(name => name.toLowerCase()));
  const name = '$'+values.length;
  const {rows} = await client.query<Person>(
    `SELECT u.id,lower(u.email) AS email, split_part(lower(u.email),'@',1) AS login FROM users u
     WHERE ${selectablePerson('u')} AND NOT u.service_account
       ${projectPeople ? `AND EXISTS (SELECT FROM (${projectPeople.sql}) allowed WHERE allowed.id=u.id)` : ''}
       AND (${name}::text[] IS NULL OR lower(u.email)=ANY(${name}) OR split_part(lower(u.email),'@',1)=ANY(${name}))`,values,
  );
  if (!projectId || !rows.length) return rows;
  const assignable = await access.can(rows.map(({id}) => id),'issue.assignable',{projectId},client);
  return rows.filter(({id}) => assignable.has(id));
}

export function personReferences(people:Person[]) {
  const refs = new Map<string,string|null>();
  for (const {id,email,login} of people) {
    refs.set(email,id);
    refs.set(login,refs.has(login) ? null : id);
  }
  return new Map([...refs].filter((entry):entry is [string,string] => entry[1] !== null));
}

export async function importProjects(access:AccessService,client:Connection,actor:Actor) {
  const visible = access.accessibleProjects(actor,'issue.create');
  const {rows} = await client.query<{id:string;key:string;actions:string[]}>(
    `SELECT p.id,p.key,allowed.actions FROM (${visible.sql}) allowed JOIN projects p USING(id) WHERE NOT p.archived`,visible.values,
  );
  return rows;
}

export async function importCatalogues(access:AccessService,client:Connection,actor:Actor,
  projects:readonly {id:string;key:string|null;actions:string[]}[]) {
  const result = new Map<string|null,Map<ImportField,Set<string>>>();
  if (!projects.length) return result;
  const byId = new Map(projects.map(project => [project.id,project]));
  const ids = [...byId.keys()];
  const boardProjects = access.accessibleProjects(actor,'board.view','read');
  const sharing = readableFilterSharing(access,actor,'f');
  const values = [...boardProjects.values,...sharing.values,ids];
  const allowedFilter = sharing.predicate.replace(/\$(\d+)/gu,(_,parameter:string) => '$'+(boardProjects.values.length+Number(parameter)));
  const selection = '$'+values.length+'::uuid[]';
  for (const {key,actions} of projects) {
    const fields = new Map<ImportField,Set<string>>([
      ['type',new Set()],['status',new Set()],['priority',new Set()],['sprint',new Set()],
    ]);
    if (key === null || !actions.includes('components.manage')) fields.set('components',new Set());
    if (key === null || !actions.includes('releases.manage')) {
      const versions = new Set<string>();
      fields.set('versions',versions);
      fields.set('fixVersions',versions);
    }
    result.set(key,fields);
  }
  const {rows} = await client.query<{project_id:string;field:ImportField;id:string;name:string;alternate:string|null}>(
    `SELECT project_id,'type' AS field,id,name,catalogue_id AS alternate FROM issue_types WHERE project_id=ANY(${selection}) AND available
     UNION ALL SELECT project_id,'status',id,name,NULL FROM issue_statuses WHERE project_id=ANY(${selection}) AND NOT retiring
     UNION ALL SELECT project_id,'priority',id,name,NULL FROM project_issue_priorities WHERE project_id=ANY(${selection})
     UNION ALL SELECT s.project_id,'sprint',s.id,s.name,NULL FROM board_sprints s JOIN boards b ON b.id=s.board_id
       WHERE s.project_id=ANY(${selection}) AND s.deleted_at IS NULL AND s.status<>'completed'
         AND s.project_id IN (SELECT id FROM (${boardProjects.sql}) allowed)
         AND (b.filter_id IS NULL OR EXISTS (SELECT FROM query_saved_filters f WHERE f.id=b.filter_id AND ${allowedFilter}))
     UNION ALL SELECT project_id,'components',id,name,NULL FROM project_components WHERE project_id=ANY(${selection})
     UNION ALL SELECT project_id,'versions',id,name,NULL FROM release_versions WHERE project_id=ANY(${selection})`, values,
  );
  const sprintNames = new Map<Set<string>,Set<string>>();
  for (const {project_id,field,id,name,alternate} of rows) {
    const {key} = byId.get(project_id)!;
    const values = result.get(key)?.get(field);
    if (!values) continue;
    values.add(id);
    if (alternate) values.add(alternate);
    const label = name.toLowerCase();
    if (field === 'sprint') {
      const seen = sprintNames.get(values) ?? new Set<string>();
      sprintNames.set(values,seen);
      if (seen.has(label)) values.delete(label);
      else { seen.add(label); values.add(label); }
    } else values.add(label);
  }
  return result;
}
