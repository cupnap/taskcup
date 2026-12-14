import { issueMentionNames, presentIssueMentions, type IssueActivity, type IssueConnection } from '../issues';
import { formatWorklogDuration, documentReferences, mentionKey, mentionRanges, type IssueMention, markdownToDocument, plainTextDocument, type Actor, type IssuePerson, type RichDocument } from '@taskcup/shared';
import type { AccessService } from '../../core';
import type { MailDocument } from './document';
import type { PoolClient } from 'pg';
import { readableWorklog, readWorklogSettings, worklogEntryProject } from '../worklog';
import type { MailItem } from './enqueue';
import type { MailDetail } from './template';

export type MailIssue = {
  id:string; projectId:string; key:string; title:string; description:string; descriptionDoc:RichDocument|null; descriptionPlain:boolean; status:string; priority:string;
  type:string; assignee:string|null; dueDate:string|null; labels:string[]; deleted:boolean;
};

type MailWorklog = {
  id: string; issueId: string; projectId: string; author: string; comment: string; startedAt: Date; seconds: number;
};
type WorklogPreview = MailWorklog & {duration: string};

export async function mailWorklogs(
  client: Pick<PoolClient, 'query'>, access: AccessService, actor: Actor, items: readonly MailItem[],
) {
  const ids = [...new Set(items.flatMap(item => item.worklogId && !item.worklogRemoved ? [item.worklogId] : []))];
  if (!ids.length) return new Map<string, WorklogPreview>();
  const visible = access.visibleIssues(actor);
  const list = '$' + (visible.values.length + 1);
  const viewer = '$' + (visible.values.length + 2);
  const project = worklogEntryProject('w', 'i');
  const {rows} = await client.query<MailWorklog>(
    `SELECT w.id,w.issue_id AS "issueId",${project} AS "projectId",u.name AS author,
         w.comment,w.started_at AS "startedAt",w.seconds
     FROM worklog_entries w JOIN (${visible.sql}) i ON i.id=w.issue_id AND i.project_id=${project}
     JOIN users u ON u.id=w.author_id
     WHERE w.id=ANY(${list}::uuid[]) AND ${readableWorklog('w.restriction', viewer, project)}`,
    [...visible.values, ids, actor.id],
  );
  if (!rows.length) return new Map<string, WorklogPreview>();
  const settings = await readWorklogSettings(client);
  return new Map(rows.map(row => [
    row.id, {...row, duration:formatWorklogDuration(row.seconds, settings, actor.language ?? 'en')},
  ]));
}

const coreFields = new Set([
  'title','description','typeId','statusId','priorityId','assigneeId','authorId','parentId',
  'attachment','labels','dueDate','resolvedAt','resolution','key','projectId','archivedAt','deletedAt','storyPoints','fixVersions','affectedVersions','originalEstimate','remainingEstimate','team',
]);
const changesPerIssue = 16;

type Documents = {issue: MailIssue; document: RichDocument}[];
type People = readonly IssuePerson[] | undefined;

// Names and files are resolved when the message is prepared: people appear
// under their current names and attachments link to the issue page.
async function documentContexts(client: IssueConnection, documents: Documents, origin: string) {
  const mediaIds = new Set<string>();
  for (const {document} of documents)
    for (const id of documentReferences(document).mediaIds) mediaIds.add(id);
  const {rows: files} = mediaIds.size ? await client.query<{id:string; issue_id:string; name:string}>(
    'SELECT id,issue_id,name FROM issue_attachments WHERE id=ANY($1::uuid[]) AND issue_id=ANY($2::uuid[])',
    [[...mediaIds], [...new Set(documents.map(({issue}) => issue.id))]]) : {rows: []};
  const attachments = new Map(files.map(file => [file.id,file]));
  return (issue: MailIssue, document: RichDocument, people: People): MailDocument => ({document, context: {
    origin,
    mentionName: key => people?.find(person => mentionKey(person) === key)?.name,
    media: id => {
      const file = attachments.get(id);
      return file?.issue_id === issue.id ? {name:file.name, url:'/browse/' + issue.key} : undefined;
    },
  }});
}

function mentionPreview(body: string, names: ReadonlyMap<string,IssueMention>) {
  let result = '';
  let offset = 0;
  for (const mention of mentionRanges(body)) {
    const {start,end} = mention;
    const name = names.get(mentionKey(mention))?.name;
    result += body.slice(offset,start) + (name ? '@' + name : '@…');
    offset = end;
  }
  return result + body.slice(offset);
}

function fields(item: MailItem) {
  if (item.kind === 'assigned') return ['assigneeId'];
  if (['statusChanged','resolved','closed','reopened'].includes(item.kind)) return ['statusId','resolvedAt','resolution'];
  return (item.fields ?? []).filter(field => coreFields.has(field) || field.startsWith('customFields.'));
}

export async function issueMailDetails(
  activity: IssueActivity, access: AccessService, client: IssueConnection, actor: Actor, issues: MailIssue[],
  groups: ReadonlyMap<string,MailItem[]>, actorNames: ReadonlyMap<string,string>, origin: string, worklogs: ReadonlyMap<string,WorklogPreview>,
) {
  const previews = new Map(issues.map(issue => {
    const history = (groups.get(issue.id) ?? []).filter(item => item.actorId).sort((a,b) => +new Date(a.at) - +new Date(b.at));
    return [issue.id, history.filter((item, index) => index < changesPerIssue || fields(item).includes('attachment'))];
  }));
  const selected = [...previews.values()].flat();
  const [comments, history] = await Promise.all([
    activity.notificationComments(actor, selected.flatMap(({issueId,commentId,kind}) =>
      issueId && commentId && kind !== 'commentDeleted' ? [{id:commentId,issueId}] : [])),
    activity.notificationHistory(actor, selected.flatMap(item => item.issueId && item.actorId && item.writerXid && fields(item).length ? [{
      issueId:item.issueId, writerXid:item.writerXid, actorId:item.actorId, fields:fields(item),
    }] : [])),
  ]);
  const byComment = new Map(comments.map(comment => [comment.id,comment]));
  const byIssue = new Map(issues.map(issue => [issue.id,issue]));
  const descriptions = new Map(issues.filter(issue => previews.get(issue.id)?.some(item => item.kind === 'created'))
    .map(issue => [issue.id, issue.descriptionDoc ?? (issue.descriptionPlain ? plainTextDocument(issue.description) : markdownToDocument(issue.description))]));
  const documents: Documents = [
    ...[...descriptions].map(([id, document]) => ({issue: byIssue.get(id)!, document})),
    ...comments.flatMap(comment => {
      const issue = byIssue.get(comment.issueId);
      return issue ? [{issue, document: comment.bodyDocument}] : [];
    }),
  ];
  const mailDocument = await documentContexts(client, documents, origin);
  const descriptionTexts = new Map([...descriptions].map(([id, document]) =>
    [id, {issueId: id, projectId: byIssue.get(id)!.projectId, document}]));
  const descriptionNames = await issueMentionNames(client, access, actor, [...descriptionTexts.values()], true);
  const descriptionPeople = (id: string) => presentIssueMentions(descriptionTexts.get(id)!, descriptionNames).mentions;
  const descriptionChanges = history.flatMap(change => change.field === 'description' && byIssue.has(change.issueId)
    ? [change.before,change.after].flatMap(value => typeof value === 'string'
      ? [{issueId: change.issueId, projectId: byIssue.get(change.issueId)!.projectId, document: markdownToDocument(value)}] : []) : []);
  const historyNames = await issueMentionNames(client, access, actor, descriptionChanges, true);
  const byChange = new Map<string,typeof history>();
  for (const change of history) {
    const key = [change.issueId, change.writerXid, change.actorId].join(':');
    const group = byChange.get(key) ?? [];
    group.push(change);
    byChange.set(key,group);
  }
  return new Map(issues.map(issue => {
    const details: MailDetail[] = [];
    const seenComments = new Set<string>();
    const seenHistory = new Set<string>();
    for (const item of previews.get(issue.id) ?? []) {
      const actor = actorNames.get(item.actorId!) ?? '';
      const comment = item.commentId && byComment.get(item.commentId);
      if (comment && !seenComments.has(comment.id)) {
        seenComments.add(comment.id);
        details.push({kind:item.kind, actor:item.kind === 'commentEdited' ? actor : comment.author.name, document:mailDocument(issue,comment.bodyDocument,comment.mentions),
          url:origin + '/browse/' + issue.key + '#comment-' + comment.id});
      }
      if (item.kind === 'created') details.push({
        kind:item.kind, actor, document:mailDocument(issue,descriptions.get(issue.id)!,descriptionPeople(issue.id)),
        fields:[
          {field:'typeId',after:issue.type}, {field:'statusId',after:issue.status},
          {field:'priorityId',after:issue.priority}, {field:'assigneeId',after:issue.assignee},
          ...(issue.dueDate ? [{field:'dueDate',after:issue.dueDate}] : []),
          ...(issue.labels.length ? [{field:'labels',after:issue.labels}] : []),
        ],
      });
      const key = [issue.id,item.writerXid,item.actorId].join(':');
      const changes = byChange.get(key)?.filter(change => fields(item).includes(change.field) && !seenHistory.has(change.id));
      const added: string[] = [];
      const removed: string[] = [];
      const values = (changes ?? []).flatMap(change => {
        seenHistory.add(change.id);
        if (change.field === 'attachment') {
          if (typeof change.after === 'string') added.push(change.after);
          if (typeof change.before === 'string') removed.push(change.before);
          return [];
        }
        const hasDisplay = change.display?.beforeText !== undefined || change.display?.afterText !== undefined;
        const formatValue = (value: unknown) =>
          change.field === 'description' && typeof value === 'string'
            ? mentionPreview(value,historyNames({issueId: change.issueId, projectId: issue.projectId, document: markdownToDocument(value)})) : value;
        return [{field:change.field, name:change.display?.fieldName, fieldKind:change.fieldKind,
          before:hasDisplay ? change.display?.beforeText : formatValue(change.before),
          after:hasDisplay ? change.display?.afterText : formatValue(change.after)}];
      });
      const changeFields = [
        ...values,
        ...(added.length ? [{field:'attachmentsAdded', after:added}] : []),
        ...(removed.length ? [{field:'attachmentsRemoved', after:removed}] : []),
      ];
      const worklog = item.worklogId ? worklogs.get(item.worklogId) : undefined;
      if (worklog) details.push({
        kind:item.kind, actor:worklog.author, worklog:true, document:{document:plainTextDocument(worklog.comment),context:{origin}},
        fields:[
          {field:'timeSpent', after:worklog.duration},
          {field:'worklogDate', fieldKind:'datetime', after:worklog.startedAt.toISOString()},
          ...changeFields,
        ],
      });
      else if (changeFields.length) details.push({kind:item.kind, actor, fields:changeFields});
      else if (item.customEventName) details.push({kind:item.kind, actor, customEventName:item.customEventName});
    }
    return [issue.id,details];
  }));
}
