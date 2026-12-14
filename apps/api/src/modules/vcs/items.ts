import type { PoolClient } from 'pg';
import type { Transaction } from '../../core';
import type { Branch, Commit, PullRequest, Repository } from './provider';

export function issueKeys(...texts:(string | null)[]) {
  const keys = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    for (const [,project,number] of text.matchAll(/(?<![\p{L}\p{N}_])([A-Z][A-Z0-9_]+)-(\d+)(?![\p{L}\p{N}_])/gu)) {
      const index = Number(number);
      if (index>0 && index<=2147483647) keys.add(project+'-'+index);
    }
  }
  return [...keys];
}

type Item = {
  kind:Branch['kind']|Commit['kind']|PullRequest['kind'];
  external_id:string; title:string; url:string|null; author:string|null; happened_at:string|null;
  source_updated_at:string|null; status:PullRequest['status']|null; reviewers:string[];
  issue_keys:string[]; deleted:boolean;
};
function storedItem(item:Branch|Commit|PullRequest):Item {
  if (item.kind === 'branch') return {
    kind:item.kind,external_id:item.name,title:item.name,url:item.url,author:null,happened_at:item.at ?? null,
    source_updated_at:null,status:null,reviewers:[],issue_keys:issueKeys(item.name),deleted:item.deleted,
  };
  if (item.kind === 'commit') return {
    kind:item.kind,external_id:item.sha.toLowerCase(),title:item.message.split(/\r?\n/,1)[0]!.slice(0,1024),
    url:item.url,author:item.author,happened_at:item.at,source_updated_at:null,status:null,reviewers:[],
    issue_keys:issueKeys(item.message,item.branch),deleted:false,
  };
  return {
    kind:item.kind,external_id:item.externalId,title:item.title,url:item.url,author:item.author,
    happened_at:item.updatedAt,source_updated_at:item.updatedAt,status:item.status,reviewers:item.reviewers,
    issue_keys:issueKeys(item.title,item.description,item.sourceBranch),deleted:false,
  };
}

export async function upsertRepository(client:PoolClient, connectionId:string, repo:Repository) {
  const {rows:[row]} = await client.query<{id:string}>(
    `INSERT INTO vcs_repositories(connection_id,external_id,name,path,url) VALUES($1,$2,$3,$4,$5)
     ON CONFLICT(connection_id,external_id) DO UPDATE SET name=excluded.name,path=excluded.path,url=excluded.url RETURNING id`,
    [connectionId,repo.externalId,repo.name,repo.path,repo.url],
  );
  return row!.id;
}

function distinctItems(items:readonly (Branch|Commit|PullRequest)[]) {
  const unique = new Map<string,Item>();
  for (const input of items) {
    const item = storedItem(input);
    const id = item.kind+':'+item.external_id;
    const previous = unique.get(id);
    if (previous && item.kind==='commit')
      item.issue_keys = [...new Set([...previous.issue_keys,...item.issue_keys])];
    unique.set(id,item);
  }
  return [...unique.values()];
}

type SavedItem = {
  id:string; kind:Item['kind']; deleted:boolean; status:Item['status'];
  previous_id:string|null; previous_status:Item['status']; previous_deleted:boolean|null;
  updated:boolean;
};

export async function saveItems(client:PoolClient, repositoryId:string, items:readonly (Branch|Commit|PullRequest)[],
  observedAt:Date|string, event?:Transaction) {
  if (!items.length) return;
  const {rows} = await client.query<SavedItem>(
    `WITH incoming AS MATERIALIZED (
       SELECT * FROM jsonb_to_recordset($2::jsonb) AS data(kind text,external_id text,title text,url text,author text,
         happened_at timestamptz,source_updated_at timestamptz,status text,reviewers jsonb,issue_keys text[],deleted boolean)
     ), previous AS MATERIALIZED (
       SELECT i.id,i.status,i.deleted,i.title,i.reviewers,i.issue_keys,i.source_updated_at,i.url
       FROM vcs_items i JOIN incoming n USING(kind,external_id) WHERE i.repository_id=$1 AND $4
     ), saved AS (
       INSERT INTO vcs_items AS current
         (repository_id,kind,external_id,title,url,author,happened_at,source_updated_at,observed_at,status,reviewers,issue_keys,deleted)
       SELECT $1,kind,external_id,title,url,author,happened_at,source_updated_at,$3,status,reviewers,issue_keys,deleted
       FROM incoming ORDER BY kind,external_id
       ON CONFLICT(repository_id,kind,external_id) DO UPDATE SET
         title=excluded.title,url=excluded.url,author=coalesce(excluded.author,current.author),happened_at=coalesce(excluded.happened_at,current.happened_at),
         source_updated_at=coalesce(excluded.source_updated_at,current.source_updated_at),
         observed_at=greatest(excluded.observed_at,current.observed_at),status=excluded.status,reviewers=excluded.reviewers,
         issue_keys=ARRAY(SELECT DISTINCT unnest(current.issue_keys || excluded.issue_keys)),deleted=excluded.deleted
       WHERE excluded.kind='commit' OR CASE
         WHEN current.source_updated_at IS NOT NULL AND excluded.source_updated_at IS NOT NULL
           THEN (excluded.source_updated_at,excluded.observed_at)>=(current.source_updated_at,current.observed_at)
         ELSE excluded.observed_at>=current.observed_at END
       RETURNING id,kind,status,deleted,title,reviewers,issue_keys,source_updated_at,url
     )
     SELECT s.id,s.kind,s.status,s.deleted,p.id AS previous_id,p.status AS previous_status,p.deleted AS previous_deleted,
       (s.title,s.reviewers,s.source_updated_at,s.url) IS DISTINCT FROM (p.title,p.reviewers,p.source_updated_at,p.url)
         OR NOT s.issue_keys <@ p.issue_keys AS updated
     FROM saved s LEFT JOIN previous p USING(id)`,
    [repositoryId,JSON.stringify(distinctItems(items)),observedAt,!!event],
  );
  if (!rows.length) return;
  await linkItems(client,repositoryId,rows.map(({id}) => id));
  if (event) await publishLifecycle(event,repositoryId,rows);
}

function lifecycle(row:SavedItem) {
  if (row.kind==='commit') return row.previous_id ? null : 'commit.created' as const;
  if (row.kind==='branch') return !row.deleted && (!row.previous_id || row.previous_deleted) ? 'branch.created' as const : null;
  if (row.status!==row.previous_status) {
    switch (row.status) {
      case 'open': return row.previous_status==='draft' ? 'pull-request.updated' as const : 'pull-request.opened' as const;
      case 'draft': return row.previous_id ? 'pull-request.updated' as const : 'pull-request.opened' as const;
      case 'merged': return 'pull-request.merged' as const;
      case 'declined': case 'closed': return 'pull-request.declined' as const;
    }
  }
  return row.updated ? 'pull-request.updated' as const : null;
}

async function publishLifecycle(tx:Transaction, repositoryId:string, items:SavedItem[]) {
  type Kind = NonNullable<ReturnType<typeof lifecycle>>;
  const entries = items.flatMap(item=>{
    const kind = lifecycle(item);
    return kind ? [{id:item.id,kind}] : [];
  });
  if (!entries.length) return;
  const {rows} = await tx.client.query<{projectId:string;kind:Kind;issueIds:string[]}>(`
    SELECT i.project_id AS "projectId",e.kind,array_agg(DISTINCT i.id) AS "issueIds"
    FROM jsonb_to_recordset($1::jsonb) e(id uuid,kind text)
    JOIN vcs_issue_links l ON l.item_id=e.id
    JOIN issues i ON i.id=l.issue_id AND i.project_id=l.matched_project_id
    WHERE i.deleted_at IS NULL AND i.archived_at IS NULL
    GROUP BY i.project_id,e.kind`,[JSON.stringify(entries)]);
  const projects = new Map<string,{kind:Kind;issueIds:string[]}[]>();
  for (const {projectId,...change} of rows) {
    const grouped = projects.get(projectId) ?? [];
    grouped.push(change);
    projects.set(projectId,grouped);
  }
  for (const [projectId,changes] of projects)
    tx.publish({type:'vcs.lifecycle.changed',payload:{repositoryId,projectId,changes}});
}

// Links are permanent by issue ID until the original mapping is revoked.
export async function linkItems(client:PoolClient, repositoryId:string, ids?:readonly string[]) {
  await client.query(
    // Resolve each key once. Keep lifecycle checks outside the unique lookup
    // so stale statistics cannot steer it to a partial project index.
    `WITH item_keys AS MATERIALIZED (
       SELECT item.id,item.kind,candidate.key
       FROM vcs_items item CROSS JOIN LATERAL unnest(item.issue_keys) AS candidate(key)
       WHERE item.repository_id=$1 AND NOT item.deleted ${ids ? 'AND item.id=ANY($2::uuid[])' : ''}
     ), matches AS MATERIALIZED (
       SELECT candidate.key,p.id AS project_id,i.id AS issue_id
       FROM (SELECT DISTINCT key FROM item_keys) candidate
       JOIN project_keys pk ON pk.key=split_part(candidate.key,'-',1)
       JOIN projects p ON p.id=pk.project_id AND p.trashed_at IS NULL
       JOIN vcs_repository_projects m ON m.project_id=p.id AND m.repository_id=$1
       CROSS JOIN LATERAL (
         SELECT current.id FROM (
           SELECT id,deleted_at,archived_at FROM issues
           WHERE project_id=p.id AND number=split_part(candidate.key,'-',2)::integer LIMIT 1
         ) current WHERE current.deleted_at IS NULL AND current.archived_at IS NULL
         UNION ALL
         SELECT i.id FROM issue_ops_key_aliases a CROSS JOIN LATERAL (
           SELECT id,deleted_at,archived_at FROM issues WHERE id=a.issue_id LIMIT 1
         ) i WHERE a.project_id=p.id AND a.number=split_part(candidate.key,'-',2)::integer
           AND i.deleted_at IS NULL AND i.archived_at IS NULL
       ) i
     ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
     SELECT m.issue_id,k.id,k.kind,m.project_id FROM item_keys k JOIN matches m USING(key)
     ON CONFLICT DO NOTHING`,
    ids ? [repositoryId,ids] : [repositoryId],
  );
}
