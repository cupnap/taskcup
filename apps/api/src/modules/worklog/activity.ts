import {registerWorklogActivity} from '../issues';
import {readableWorklog} from './visibility';

registerWorklogActivity({
  rows: (issue, actor, scope) => `SELECT w.id,w.issue_id AS "issueId",w.created_at AS "createdAt",
     jsonb_build_object('id',u.id,'name',u.name) AS person,'worklog' AS kind,
     NULL::text AS body,NULL::timestamptz AS "editedAt",NULL::text AS field,
     jsonb_build_object('id',w.id,'issueId',w.issue_id,'seconds',w.seconds,
       'startedAt',w.started_at,'comment',w.comment,
       'author',jsonb_build_object('id',u.id,'name',u.name),
       'visibility',CASE WHEN w.restriction IS NOT NULL THEN
         jsonb_build_object('kind',split_part(w.restriction,':',1),'id',split_part(w.restriction,':',2)) END,
       'createdAt',w.created_at,'updatedAt',w.updated_at) ||
       CASE WHEN w.external_author IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('externalAuthor',w.external_author) END AS before,NULL::jsonb AS after,false AS "anonymousAuthor"
     FROM worklog_entries w JOIN ${scope} i ON i.id=w.issue_id JOIN users u ON u.id=w.author_id
     WHERE w.issue_id=${issue} AND i.deleted_at IS NULL AND ${readableWorklog('w.restriction', actor, 'i.project_id')}`,
  history: actor => ' AND ' + readableWorklog('h.worklog_restriction', actor, 'i.project_id'),
  async present(rows, issue, actor, access, client) {
    const actions = await access.issueActions(actor, {projectId: issue.projectId, issueId: issue.id}, client);
    return rows.map(({before}) => ({
      ...before,
      startedAt: new Date(before.startedAt).toISOString(),
      createdAt: new Date(before.createdAt).toISOString(),
      updatedAt: new Date(before.updatedAt).toISOString(),
      canEdit: actions.includes('worklog.edit.any') || (before.author.id === actor.id && actions.includes('worklog.edit.own')),
      canDelete: actions.includes('worklog.delete.any') || (before.author.id === actor.id && actions.includes('worklog.delete.own')),
    }));
  },
});
