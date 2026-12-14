import {commentAudienceCte,commentProjectKeys} from '../../core/comment-audience';
import type {Actor,WebhookObject} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,visibleIssues} from '../../core';
import {commentEventAudienceSql,commentEventSnapshotSql} from '../issues';

export const automationCommentAudiences = (person:string, filters:string) =>
  commentAudienceCte(person,`SELECT DISTINCT i.project_id FROM automation_runs r JOIN issues i ON i.id=r.issue_id
    WHERE r.context ? 'commentSource' ${filters}`);

export function automationCommentAudienceSql(run: string, project:string) {
  const source=`(${run}.context->'commentSource')`;
  const keys=commentProjectKeys(project);
  return `(CASE WHEN ${source} IS NULL THEN true ELSE (
    ${commentEventAudienceSql(`${run}.issue_id`, `(${source}->>'commentId')::uuid`, `${source}->'commentAccess'`,
    `${source}->>'event'='issue.comment.deleted'`,keys)}
    AND ${commentEventSnapshotSql(`${source}->'commentNextAccess'`,keys)}
    AND ${commentEventSnapshotSql(`${source}->'commentRunAccess'`,keys)}
  ) END)`;
}
import {readableWorklog} from '../worklog';

export async function readableAutomationRuns(access:AccessService,client:Pick<PoolClient,'query'>,actor:Actor,ids:string[]) {
  const visible=visibleIssues(access,actor,true);
  const {rows}=await client.query<Extract<WebhookObject,{kind:'automation-run'}>>(`
    WITH readable AS NOT MATERIALIZED (${visible.sql}),
      ${automationCommentAudiences('$'+(visible.values.length+2),`AND r.id=ANY($${visible.values.length+1}::uuid[])`)}
    SELECT 'automation-run' AS kind,r.id,r.rule_id AS "ruleId",r.status FROM automation_runs r LEFT JOIN issues source ON source.id=r.issue_id
    WHERE r.id=ANY($${visible.values.length+1}::uuid[])
    AND ${automationCommentAudienceSql('r','source.project_id')}
    AND ${readableWorklog('r.worklog_restriction','$'+(visible.values.length+2),'r.project_id')}
    AND NOT EXISTS (SELECT FROM (
      SELECT r.issue_id AS id WHERE r.issue_id IS NOT NULL
      UNION SELECT (t->>'issueId')::uuid FROM jsonb_array_elements(r.trace) t WHERE t->>'issueId' IS NOT NULL
    ) ref WHERE (SELECT true FROM readable i WHERE i.id=ref.id LIMIT 1) IS NULL)`,[...visible.values,ids,actor.id]);
  return rows;
}
