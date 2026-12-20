import type {Transaction} from '../../core';
import type {EnvironmentIssue} from './project-environment';
import type {EnvironmentDestination} from './project-environment-write';
import {reportProblems} from './project-reports';

const reason='sprint-level';

// Taskcup plans standard issues: epics stay out of sprints and a subtask follows its parent. Sources that plan every issue on
// its own name the sprints such an issue had there. Jira follows the same rules, so its transfer has nothing to name.
export async function reportSprintLevels(tx:Transaction,target:EnvironmentDestination,rows:EnvironmentIssue[]) {
  if (target.writeback?.mode==='pairs') return;
  const members=rows.flatMap(({issueId,issue})=>issue.environment?.sprints?[{id:issueId,remote:issue.id,key:issue.key,ids:issue.environment.sprints}]:[]);
  if (!members.length) return;
  const {rows:left}=await tx.client.query<{remote:string;key:string;names:string[]}>(`SELECT x.remote,x.key,array_agg(s.name ORDER BY s.start_date,s.id) AS names
    FROM jsonb_to_recordset($2::jsonb) x(id uuid,remote text,key text,ids text[]) JOIN issues i ON i.id=x.id AND i.project_id=$3
    JOIN issue_types t ON t.id=i.type_id AND (t.subtask OR t.epic)
    JOIN peer_project_environment_refs r ON r.site_id=$1 AND r.kind='sprint' AND r.remote_id=ANY(x.ids)
    JOIN board_sprints s ON s.id=r.local_id AND s.deleted_at IS NULL
    LEFT JOIN issues parent ON parent.id=i.parent_id AND t.subtask
    WHERE parent.board_sprint_id IS DISTINCT FROM s.id
      AND NOT EXISTS(SELECT FROM board_imported_sprint_members m WHERE m.issue_id=parent.id AND m.sprint_id=s.id)
    GROUP BY x.remote,x.key`,[target.siteId,JSON.stringify(members),target.projectId]);
  const named=new Set(left.map(row=>row.remote)),cleared=members.filter(row=>!named.has(row.remote)).map(row=>row.remote);
  if (cleared.length) await tx.client.query('DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=ANY($2) AND reason=$3',[target.siteId,cleared,reason]);
  await reportProblems(tx,target.siteId,left.map(({remote,key,names})=>({id:remote,reason,values:names,issueId:remote,issueKey:key})));
}
