import {useState} from 'react';
import {goalStatusSchema, type GoalHistoryEntry} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {useText} from '../../i18n';
import {Loading, Notice} from '../../ui/components';
import {formatCalendarDay} from '../../ui/DateTimeInput';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {More} from '../issues/common';
import {goalPath} from './paths';
import {GoalScore} from './Updates';

type GoalChange = GoalHistoryEntry['changes'][number];
const labels = {
  name: 'goals.name',
  ownerId: 'goals.owner',
  parentId: 'goals.parent',
  targetDate: 'goals.targetDate',
  status: 'goals.status',
  score: 'goals.score',
  archivedAt: 'goals.archiveState',
} as const;

function HistoryValue({change, side, projectId}: {change: GoalChange; side: 'before' | 'after'; projectId: string}) {
  const {t, locale, date} = useText();
  const value = change[side];
  const label = side === 'before' ? change.beforeLabel : change.afterLabel;
  if (typeof value === 'number') return <GoalScore score={value} />;
  if (change.field === 'archivedAt') return value
    ? <time dateTime={value}>{t('goals.archivedAt', {date: date(value)})}</time>
    : t('goals.active');
  if (value === null) return <span className="muted">{t('issues.none')}</span>;
  if (change.field === 'targetDate') return <time dateTime={value}>{formatCalendarDay(value, locale)}</time>;
  if (change.field === 'parentId') return <Link to={goalPath(projectId, value)}>{label ?? t('goals.parent')}</Link>;
  if (change.field === 'ownerId') return label ?? t('goals.previousMember');
  if (change.field === 'status') {
    const parsed = goalStatusSchema.safeParse(value);
    if (parsed.success) return t(`goals.status.${parsed.data}`);
  }
  return value;
}

export function GoalHistory({projectId, id, revision}: {projectId: string; id: string; revision: number}) {
  const {t, date} = useText();
  const [open, setOpen] = useState(false);
  const result = usePages<GoalHistoryEntry>(open ? goalPath(projectId, id) + '/history' : null, revision);
  return <details className="goals-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('goals.history')}</summary>
    <Notice error={result.error} />
    {open && !result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <p className="muted">{t('goals.noHistory')}</p>}
    {result.items.length > 0 && <ul className="goals-feed">
      {result.items.map(entry => <li className="panel" key={entry.id}>
        <div className="goals-update-meta">
          {entry.actorName && <span>{entry.actorName}</span>}
          <time dateTime={entry.createdAt}>{date(entry.createdAt)}</time>
        </div>
        <dl className="goals-history-changes">
          {entry.changes.map(change => <div key={change.field}>
            <dt>{t(labels[change.field])}</dt>
            <dd>
              <span><HistoryValue change={change} side="before" projectId={projectId} /></span>
              <Icon name="arrow" />
              <span><HistoryValue change={change} side="after" projectId={projectId} /></span>
            </dd>
          </div>)}
        </dl>
      </li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
  </details>;
}
