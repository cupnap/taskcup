import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

const batchSize = 500;
const projectPage = 'SELECT id,archived FROM projects WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2';
const issuePage = `
  SELECT i.id,i.number,i.parent_id AS "parentId",i.archived_at IS NOT NULL AS archived,s.category,
         CASE WHEN t.subtask THEN 'subtask' WHEN t.epic THEN 'epic' ELSE 'standard' END AS level
  FROM issues i JOIN issue_types t ON t.id=i.type_id JOIN issue_statuses s ON s.id=i.status_id
  WHERE i.project_id=$1 AND i.number>$2 AND i.deleted_at IS NULL ORDER BY i.number LIMIT $3`;
type Project = {id:string;archived:boolean};
type Link = {id:string;source_id:string;target_id:string;kind:string};

export async function copySandboxStructure(source: Pool, target: PoolClient, owner: string) {
  await target.query(`CREATE TEMP TABLE sandbox_issue_map
    (source_id uuid PRIMARY KEY,target_id uuid NOT NULL,parent_source_id uuid) ON COMMIT PRESERVE ROWS`);
  let after: string | null = null;
  let count = 0;
  for (;;) {
    const {rows}: {rows:Project[]} = await source.query<Project>(projectPage,[after,batchSize]);
    if (!rows.length) break;
    for (const project of rows) {
      const targetId = randomUUID();
      const number = ++count;
      await target.query('INSERT INTO projects(id,key,name,lead_id,archived) VALUES($1,$2,$3,$4,$5)',
        [targetId,'SB'+number,'Песочница '+number,owner,project.archived]);
      await target.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'admin')",[targetId,owner]);
      await copyIssues(source,target,project.id,targetId,owner);
    }
    after = rows.at(-1)!.id;
  }
  await copyRelations(source,target);
  await target.query('DROP TABLE pg_temp.sandbox_issue_map');
}

type Issue = {id:string;number:number;parentId:string|null;archived:boolean;category:string;level:string};
async function copyIssues(source: Pool, target: PoolClient, sourceProject: string, projectId: string, owner: string) {
  let cursor = 0;
  let count = 0;
  for (;;) {
    const {rows} = await source.query<Issue>(issuePage,[sourceProject,cursor,batchSize]);
    if (!rows.length) break;
    const mapped = rows.map(row => ({...row,targetId:randomUUID(),number:++count}));
    // Persist only synthetic IDs and current seed types/statuses. The private
    // source IDs live in a session-local lookup until links have been built.
    await target.query(`
      WITH batch AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($3) AS i(id uuid, "targetId" uuid,
        number int, "parentId" uuid, archived boolean, category text, level text)),
      copied AS (
        INSERT INTO issues(id,project_id,number,type_id,status_id,priority_id,title,author_id,archived_at,resolved_at)
        SELECT i."targetId",$1,i.number,t.id,s.id,p.id,'Задача '||i.number,$2,
          CASE WHEN i.archived THEN statement_timestamp() END,CASE WHEN i.category='done' THEN statement_timestamp() END
        FROM batch i
        JOIN issue_types t ON t.project_id=$1 AND
          CASE i.level WHEN 'subtask' THEN t.subtask WHEN 'epic' THEN t.epic ELSE t.is_default END
        JOIN issue_statuses s ON s.project_id=$1 AND s.category=i.category
        CROSS JOIN issue_priorities p WHERE p.is_default RETURNING id
      )
      INSERT INTO pg_temp.sandbox_issue_map(source_id,target_id,parent_source_id)
      SELECT b.id,c.id,b."parentId" FROM batch b JOIN copied c ON c.id=b."targetId"`,[projectId,owner,JSON.stringify(mapped)]);
    cursor = rows.at(-1)!.number;
  }
  await target.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1',[projectId,count]);
}

async function copyRelations(source: Pool, target: PoolClient) {
  await target.query(`UPDATE issues i SET parent_id=parent.target_id FROM pg_temp.sandbox_issue_map child
    JOIN pg_temp.sandbox_issue_map parent ON parent.source_id=child.parent_source_id WHERE i.id=child.target_id`);
  let after: string | null = null;
  for (;;) {
    const {rows}: {rows:Link[]} = await source.query<Link>(`
      SELECT id,source_id,target_id,CASE WHEN kind IN ('blocks','duplicates') THEN kind ELSE 'relates' END AS kind
      FROM issue_links WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2`,[after,batchSize]);
    if (!rows.length) break;
    await target.query(`
      INSERT INTO issue_links(source_id,target_id,kind)
      SELECT CASE WHEN l.kind='relates' THEN least(s.target_id,t.target_id) ELSE s.target_id END,
        CASE WHEN l.kind='relates' THEN greatest(s.target_id,t.target_id) ELSE t.target_id END,l.kind
      FROM jsonb_to_recordset($1) AS l(source_id uuid,target_id uuid,kind text)
      JOIN pg_temp.sandbox_issue_map s ON s.source_id=l.source_id
      JOIN pg_temp.sandbox_issue_map t ON t.source_id=l.target_id ON CONFLICT DO NOTHING`,[JSON.stringify(rows)]);
    after = rows.at(-1)!.id;
  }
}
