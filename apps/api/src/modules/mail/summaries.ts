import {constantText, localeSql} from '../../core/issue-constant-text';
import type { Actor, NotificationKind } from '@taskcup/shared';
import type { Pool } from 'pg';
import type { AccessService } from '../../core';
import { canReadBoardEvent } from '../boards';
import type { IssueActivity } from '../issues';
import { readableNotificationWorklog } from '../notifications';
import { issueMailDetails, mailWorklogs, type MailIssue } from './details';
import type { MailItem } from './enqueue';
import type { MailSummary } from './template';

export async function summarizeMailItems(
  pool: Pool, access: AccessService, activity: IssueActivity, actor: Actor,
  items: MailItem[], origin: string, digest: boolean,
) {
  const worklogs = await mailWorklogs(pool, access, actor, items);
  const removed = items.filter(item => item.worklogRemoved && item.worklogId);
  const {rows: readableRemovals} = removed.length ? await pool.query<{id:string}>(`
      SELECT x.id FROM jsonb_to_recordset($1::jsonb) x(id uuid,project uuid,restriction text)
      WHERE ${readableNotificationWorklog('x.id', 'TRUE', 'x.restriction', 'NULL::uuid', 'x.project', '$2')}`,
    [JSON.stringify(removed.map(item => ({id:item.worklogId, project:item.projectId, restriction:item.worklogRestriction}))), actor.id]) : {rows:[]};
  const readableRemovedIds = new Set(readableRemovals.map(row => row.id));
  const groups = new Map<string, MailItem[]>();
  for (const item of items) {
    if (item.worklogId) {
      const worklog = worklogs.get(item.worklogId);
      if (item.worklogRemoved ? !readableRemovedIds.has(item.worklogId) :
        !worklog || worklog.issueId !== item.issueId || worklog.projectId !== item.projectId) continue;
    }
    const id = item.issueId ?? item.sprintId ?? item.versionId;
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(item);
    else groups.set(id, [item]);
  }
  const result: MailSummary[] = [];
  const templateItems: MailItem[] = [];
  const visible = access.visibleIssues(actor,true);
  const language = localeSql(actor.language);
  const issueIds = [...groups.values()].flatMap(group => group[0]?.issueId ? [group[0].issueId] : []);
  const actorIds = [...new Set(items.flatMap(item => item.actorId ? [item.actorId] : []))];
  const [{rows:issues},{rows:names}] = await Promise.all([
    issueIds.length ? pool.query<MailIssue>(
      `SELECT i.id,i.project_id AS "projectId",p.key||'-'||i.number AS key,i.title,i.deleted_at IS NOT NULL AS deleted,
           i.description,i.description_doc AS "descriptionDoc",i.description_plain AS "descriptionPlain",${constantText('t', language, 'name', 'tc')} AS type,
           ${constantText('s', language)} AS status,${constantText('r', language)} AS priority,a.name AS assignee,i.due_date::text AS "dueDate",i.labels
         FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
         JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id
         JOIN issue_statuses s ON s.id=i.status_id
         JOIN issue_priorities r ON r.id=i.priority_id LEFT JOIN users a ON a.id=i.assignee_id
         WHERE i.id=ANY($${visible.values.length + 1}::uuid[])`, [...visible.values, issueIds],
    ) : {rows:[]},
    actorIds.length ? pool.query<{id:string;name:string}>(
      'SELECT id,name FROM users WHERE id=ANY($1::uuid[])',[actorIds],
    ) : {rows:[]},
  ]);
  const actorNames = new Map(names.map(row => [row.id,row.name]));
  const issueSummaries = new Map(issues.flatMap(issue => {
    const items = groups.get(issue.id)!.filter(item => item.projectId === issue.projectId && issue.deleted === (item.kind === 'deleted'));
    groups.set(issue.id, items);
    return items.length ? [[issue.id, summary(items)] as const] : [];
  }));
  const readableIssues = issues.filter(issue => !issue.deleted && issueSummaries.has(issue.id));
  const previewIssues = digest ? readableIssues.sort((a,b) =>
    +issueSummaries.get(b.id)!.at - +issueSummaries.get(a.id)!.at).slice(0,25) : readableIssues;
  const details = await issueMailDetails(activity,access,pool,actor,previewIssues,groups,actorNames,origin,worklogs);
  for (const {id,key,title,deleted} of issues) {
    const issueSummary = issueSummaries.get(id);
    if (!issueSummary) continue;
    templateItems.push(...groups.get(id)!);
    result.push({key,title,url:deleted ? '' : origin + '/browse/' + key,details:details.get(id),
      ...(deleted && {unavailable:true}), ...issueSummary});
  }

  const sprintIds = [...groups.values()].flatMap(group => group[0]?.sprintId ? [group[0].sprintId] : []);
  const {rows: sprints} = sprintIds.length ? await pool.query<{id: string; title: string; project_id: string; board_id: string}>(
    `SELECT s.id,s.name AS title,b.project_id,b.id AS board_id FROM board_sprints s JOIN boards b ON b.id=s.board_id
       WHERE s.id=ANY($1::uuid[]) AND s.deleted_at IS NULL`, [sprintIds],
  ) : {rows: []};
  for (const sprint of sprints) {
    if (!await canReadBoardEvent(access, actor, {projectId: sprint.project_id, boardId: sprint.board_id}, pool)) continue;
    const eligible = groups.get(sprint.id)!.filter(item => item.projectId === sprint.project_id);
    if (!eligible.length) continue;
    templateItems.push(...eligible);
    result.push({title: sprint.title, url: origin + '/projects/' + sprint.project_id + '/boards?board=' + sprint.board_id,
      details:eligible.slice(0,16).flatMap(item =>
        item.actorId ? [{kind:item.kind,actor:actorNames.get(item.actorId) ?? ''}] : []),
      ...summary(eligible)});
  }
  const versionIds = [...groups.values()].flatMap(group => group[0]?.versionId ? [group[0].versionId] : []);
  const {rows: versions} = versionIds.length ? await pool.query<{
    id: string; title: string; projectId: string; released: boolean; waiting: boolean;
  }>(
    `SELECT v.id,v.name AS title,v.project_id AS "projectId",v.released,coalesce(a.state='waiting',false) AS waiting
       FROM release_versions v LEFT JOIN release_approvers a ON a.version_id=v.id AND a.user_id=$2
       WHERE v.id=ANY($1::uuid[]) AND NOT v.archived`, [versionIds, actor.id],
  ) : {rows: []};
  for (const version of versions) {
    if (!await access.can(actor, 'project.view', {projectId: version.projectId}, pool, 'read')) continue;
    const eligible = groups.get(version.id)!.filter(item => item.projectId === version.projectId &&
      (item.kind === 'versionReleased' ? version.released : !version.released && version.waiting));
    if (!eligible.length) continue;
    templateItems.push(...eligible);
    result.push({
      title: version.title, link: 'release', url: origin + '/projects/' + version.projectId + '/releases/' + version.id,
      details: eligible.slice(0,16).map(item => ({kind: item.kind, actor: actorNames.get(item.actorId ?? '') ?? ''})),
      ...summary(eligible),
    });
  }
  const issueTargets = issues.filter(({id}) => issueSummaries.has(id)).map(({id,projectId,deleted}) => ({id,projectId,deleted}));
  return {groups:result.sort((a, b) => +b.at - +a.at),templateItems,issueTargets};
}

function summary(items: MailItem[]) {
  let at = new Date(items[0]!.at);
  const counts: Partial<Record<NotificationKind, number>> = {};
  for (const item of items) {
    const date = new Date(item.at);
    if (date > at) at = date;
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
  }
  return {at, counts};
}
