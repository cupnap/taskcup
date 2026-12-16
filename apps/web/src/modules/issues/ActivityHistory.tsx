import {checkDocument, commentVisibilitySchema, documentToText, issueLinkTypeSchema, type IssueHistory, type WorklogSettings} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {Avatar} from '../../ui/components';
import {RichView} from '../../ui/editor';
import {RegionalTimestamp} from '../../ui/RegionalTimestamp';
import {useExtraHistoryValue} from '../issue-extras/values';
import {useWorklogDuration} from '../worklog/presentation';
import {useCommentAudienceLabel, type CommentAudienceOption} from './CommentControls';

const labels: Record<string, MessageKey> = {
  'source.type':'issues.field.type','source.status':'issues.field.status','source.priority':'issues.field.priority',
  'source.assignee':'issues.field.assignee','source.reporter':'issues.field.author','source.components':'components.field',
  'source.fixVersions':'import.field.fixVersions','source.affectedVersions':'releases.affectedVersions',
  'source.sprint':'import.field.sprint','source.estimate':'boards.storyPoints',
  title: 'issues.field.title',
  description: 'issues.field.description',
  typeId: 'issues.field.type',
  statusId: 'issues.field.status',
  priorityId: 'issues.field.priority',
  assigneeId: 'issues.field.assignee',
  securityLevelId: 'permissions.level',
  parentId: 'issues.field.parent',
  labels: 'issues.field.labels',
  dueDate: 'issues.field.dueDate',
  resolvedAt: 'issues.field.resolvedAt',
  comment: 'issues.field.comment',
  attachment: 'issues.field.attachment',
  link: 'issues.field.link',
};

export function History({row, worklog, audiences}: {row: IssueHistory; worklog?: WorklogSettings; audiences:readonly CommentAudienceOption[]}) {
  const {t, number, lookup} = useText();
  const extraValue = useExtraHistoryValue();
  const duration = useWorklogDuration(worklog);
  const audienceLabel = useCommentAudienceLabel(audiences);
  const commentBody = row.field.startsWith('commentBody.');
  const commentVisibility = row.field.startsWith('commentVisibility.');
  const commentPin = row.field.startsWith('commentPin.');
  const field = commentBody ? 'issues.history.commentBody' : commentVisibility ? 'issues.comment.visibility'
    : commentPin ? 'issues.comment.pinHistory' : Object.hasOwn(labels, row.field) ? labels[row.field] : undefined;
  const label = row.display?.fieldName ?? (field ? t(field) : row.display && lookup(row.display.labelKey) || row.field);
  function value(raw: unknown, formatted?: string | null): React.ReactNode {
    const extra = extraValue(row.field, raw);
    if (extra !== undefined) return extra;
    if (formatted !== undefined) return formatted || t('issues.none');
    if (raw == null || raw === '') return t('issues.none');
    if (commentVisibility) {
      const visibility = commentVisibilitySchema.safeParse(raw);
      if (visibility.success) return audienceLabel(visibility.data);
    }
    if (commentPin && typeof raw === 'boolean') return t(raw ? 'issues.comment.pinned' : 'issues.comment.unpinned');
    if ((row.field === 'resolvedAt' || row.field === 'archivedAt' || row.field === 'deletedAt') &&
        typeof raw === 'string' && Number.isFinite(Date.parse(raw)))
      return <RegionalTimestamp value={raw} />;
    if (typeof raw === 'string') return row.field==='forms' ? lookup('forms.status.'+raw) ?? raw : raw;
    if (typeof raw === 'number') return row.field === 'originalEstimate' || row.field === 'remainingEstimate'
      ? duration(raw) : number(raw);
    if (Array.isArray(raw)) return raw.length ? raw.join(', ') : t('issues.none');
    if (typeof raw === 'object') {
      if (row.field==='forms' && 'name' in raw && typeof raw.name==='string' && 'status' in raw && typeof raw.status==='string')
        return t('forms.historyValue',{name:raw.name,status:lookup('forms.status.'+raw.status)??raw.status});
      if ((row.field === 'description' || commentBody) && 'type' in raw && raw.type === 'doc') {
        const checked = checkDocument(raw, {unbounded: true});
        if (checked.ok) {
          const summary = Array.from(documentToText(checked.document)).slice(0, 121);
          const excerpt = summary.length > 120 ? summary.slice(0, 120).join('') + '…' : summary.join('');
          return <details className="issue-history-document">
            <summary>{excerpt || t('issues.history.document')}</summary>
            <RichView document={checked.document} />
          </details>;
        }
      }
      const deleted = 'deleted' in raw && raw.deleted === true;
      const direction = issueLinkTypeSchema.safeParse('kind' in raw ? raw.kind : undefined);
      if (row.field === 'link' && direction.success) {
        const target = deleted ? t('issues.deletedIssue') : 'key' in raw && typeof raw.key === 'string' ? raw.key : '';
        const directionLabel = 'label' in raw && typeof raw.label === 'string' ? raw.label
          : lookup('issues.link.' + direction.data) ?? t('issues.unknown');
        return <>{directionLabel} {target}</>;
      }
      if (deleted)
        return t(row.field === 'attachment' ? 'issues.deletedAttachment' : row.field === 'parentId' ? 'issues.deletedIssue' : 'issues.deletedValue');
    }
    return t('issues.unknown');
  }
  return (
    <article className="issue-activity-item">
      <Avatar name={row.actor.name} />
      <div>
        <header className="issue-activity-meta">
          <strong>{row.actor.name}</strong>
          <span>{t('issues.historyChange', {field: label})}</span>
          <RegionalTimestamp value={row.createdAt} />
        </header>
        <dl className="issue-history-values" data-diff={row.field === 'description' || undefined}>
          <div><dt>{t('issues.before')}</dt><dd>{value(row.before, row.display?.beforeText)}</dd></div>
          <div><dt>{t('issues.after')}</dt><dd>{value(row.after, row.display?.afterText)}</dd></div>
        </dl>
      </div>
    </article>
  );
}
