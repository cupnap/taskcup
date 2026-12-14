import type { Actor, DomainEvent } from '@taskcup/shared';
import { z } from 'zod';
import { ApiError, type Transaction } from '../../core';
import { external, jiraBranch, jiraCommit, jiraEntities, jiraPull, partialRepository, type jiraRepository } from './jira-schemas';

type Repository = z.output<typeof jiraRepository>;
type EntityGroup = typeof jiraEntities[number];
type EntityError = {id:string;errorMessages:{message:string}[]};
type Incoming = {
  kind:'branch'|'commit'|'request'; external_id:string; title:string; url:string; author?:string;
  happened_at?:string; status?:string; reviewers?:string[]; revision:number; issue_ids:string[];
};
type Saved = {id:string;kind:Incoming['kind'];external_id:string;status:string|null;previous_status:string|null};
type Change = Extract<DomainEvent,{type:'vcs.lifecycle.changed'}>['payload']['changes'][number];
const entitySchema = {commits:jiraCommit,branches:jiraBranch,pullRequests:jiraPull};

export function submittedId(value:unknown,index:number) {
  const candidate = z.object({id:external(1024)}).safeParse(value);
  return candidate.success ? candidate.data.id : '#'+(index+1);
}

export function prepareRepositories(body:unknown[]) {
  return body.map((raw,index)=>{
    const parsed = partialRepository.safeParse(raw);
    if (!parsed.success) return {id:submittedId(raw,index),repository:null,entities:[],errors:{}};
    const repository = parsed.data;
    const errors:Partial<Record<EntityGroup,EntityError[]>> = {};
    const entities = jiraEntities.flatMap(group=>repository[group].flatMap((raw,at)=>{
      const item = entitySchema[group].safeParse(raw);
      if (item.success) return [{group,item:item.data}];
      (errors[group] ??= []).push({id:submittedId(raw,at),errorMessages:[{message:'Invalid development entity'}]});
      return [];
    }));
    return {id:repository.id,repository,entities,errors};
  });
}

type Entity = ReturnType<typeof prepareRepositories>[number]['entities'][number]['item'];
export function storedJiraEntity(item:Entity,issueIds:string[]):Incoming {
  const base = {external_id:item.id,url:item.url,revision:item.updateSequenceId,issue_ids:issueIds};
  if ('message' in item) return {...base,kind:'commit',title:item.message,
    happened_at:item.authorTimestamp,author:item.author?.name};
  if ('status' in item) return {...base,kind:'request',title:item.title,status:item.status.toLowerCase(),
    happened_at:item.lastUpdate,author:item.author?.name,reviewers:item.reviewers?.flatMap(person=>person.name ? [person.name] : [])};
  return {...base,kind:'branch',title:item.name,happened_at:item.lastCommit?.authorTimestamp};
}

function changeKind(item:Saved):Change['kind'] | undefined {
  if (item.kind==='commit') return item.previous_status===null ? 'commit.created' : undefined;
  if (item.kind==='branch') return item.previous_status===null ? 'branch.created' : undefined;
  if (item.status===item.previous_status) return 'pull-request.updated';
  if (item.status==='merged') return 'pull-request.merged';
  if (item.status==='declined' || item.status==='closed') return 'pull-request.declined';
  return item.previous_status===null ? 'pull-request.opened' : 'pull-request.updated';
}

export async function saveJiraRepository(tx:Transaction,actor:Actor,projectId:string,repository:Repository,
  items:Incoming[],preventTransitions:boolean) {
  const {client} = tx;
  let {rows:[connection]} = await client.query<{id:string}>('SELECT id FROM vcs_connections WHERE jira_publisher_id=$1',[actor.id]);
  if (!connection) {
    await client.query(`INSERT INTO vcs_connections(name,provider,base_url,jira_publisher_id)
      VALUES('Jira development information','jira','https://jira-devinfo.invalid',$1)
      ON CONFLICT(jira_publisher_id) DO NOTHING`,[actor.id]);
    ({rows:[connection]} = await client.query<{id:string}>('SELECT id FROM vcs_connections WHERE jira_publisher_id=$1',[actor.id]));
  }
  if (!connection) throw new ApiError(409,'DEVOPS_PUBLISHER_CHANGED','Try the submission again');
  const externalId = projectId+':'+repository.id;
  const {rows:[saved]} = await client.query<{id:string}>(`
    INSERT INTO vcs_repositories AS r (connection_id,external_id,name,path,url,jira_revision)
    VALUES($1,$2,$3,$3,$4,$5)
    ON CONFLICT(connection_id,external_id) DO UPDATE SET name=excluded.name,path=excluded.path,url=excluded.url,
      jira_revision=excluded.jira_revision WHERE r.jira_revision<excluded.jira_revision
    RETURNING id`,[connection.id,externalId,repository.name,repository.url,repository.updateSequenceId]);
  const repositoryId = saved?.id ?? (await client.query<{id:string}>(`
    SELECT id FROM vcs_repositories WHERE connection_id=$1 AND external_id=$2`,[connection.id,externalId])).rows[0]!.id;
  await client.query('INSERT INTO vcs_repository_projects(repository_id,project_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
    [repositoryId,projectId]);
  if (!items.length) return;

  const unique = new Map<string,Incoming>();
  for (const item of items) {
    const key = item.kind+':'+item.external_id;
    if ((unique.get(key)?.revision ?? -1) < item.revision) unique.set(key,item);
  }
  const incoming = JSON.stringify([...unique.values()]);
  const {rows} = await client.query<Saved>(`
    WITH incoming AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($2) x(kind text,external_id text,title text,url text,author text,
        happened_at timestamptz,status text,reviewers jsonb,revision bigint)
    ), previous AS MATERIALIZED (
      SELECT i.id,coalesce(i.status,'stored') AS status FROM vcs_items i
      JOIN incoming n USING(kind,external_id) WHERE i.repository_id=$1
    ), saved AS (
      INSERT INTO vcs_items AS i(repository_id,kind,external_id,title,url,author,happened_at,source_updated_at,
        observed_at,status,reviewers,jira_revision)
      SELECT $1,kind,external_id,title,url,author,happened_at,happened_at,statement_timestamp(),status,coalesce(reviewers,'[]'),revision
      FROM incoming ORDER BY kind,external_id
      ON CONFLICT(repository_id,kind,external_id) DO UPDATE SET title=excluded.title,url=excluded.url,author=excluded.author,
        happened_at=excluded.happened_at,source_updated_at=excluded.source_updated_at,observed_at=excluded.observed_at,
        status=excluded.status,reviewers=excluded.reviewers,jira_revision=excluded.jira_revision
      WHERE i.jira_revision<excluded.jira_revision RETURNING id,kind,external_id,status
    )
    SELECT s.*,p.status AS previous_status FROM saved s LEFT JOIN previous p USING(id)`,[repositoryId,incoming]);
  if (!rows.length) return;
  const {rows:links} = await client.query<{item_id:string;issue_id:string}>(`
    WITH permitted AS MATERIALIZED (
      SELECT v.id AS item_id,i.id AS issue_id,v.kind FROM jsonb_to_recordset($2) x(kind text,external_id text,issue_ids uuid[])
      JOIN vcs_items v USING(kind,external_id)
      CROSS JOIN LATERAL unnest(x.issue_ids) ref(id)
      JOIN issues i ON i.id=ref.id AND i.project_id=$3 AND i.archived_at IS NULL AND i.deleted_at IS NULL
      WHERE v.id=ANY($1::uuid[])
    ), recorded AS (
      INSERT INTO vcs_issue_links(item_id,issue_id,kind,matched_project_id)
      SELECT item_id,issue_id,kind,$3 FROM permitted ON CONFLICT DO NOTHING
    )
    SELECT DISTINCT item_id,issue_id FROM permitted`,
  [rows.map(row=>row.id),incoming,projectId]);
  const changes = new Map<Change['kind'],Set<string>>();
  const current = new Map(rows.map(item=>[item.id,changeKind(item)]));
  for (const {item_id,issue_id} of links) {
    const kind = current.get(item_id);
    if (!kind) continue;
    const picked = changes.get(kind) ?? new Set<string>();
    picked.add(issue_id);
    changes.set(kind,picked);
  }
  if (changes.size) tx.publish({type:'vcs.lifecycle.changed',payload:{
    repositoryId,projectId,preventTransitions,changes:[...changes].map(([kind,issues])=>({kind,issueIds:[...issues]})),
  }});
}
