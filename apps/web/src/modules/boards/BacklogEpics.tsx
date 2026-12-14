import type { BoardEpic } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { epicStatusLabels, EpicSwatch } from '../issue-extras/values';
import { More } from '../issues/common';

export type EpicList = {
  items: BoardEpic[];
  hasMore: boolean;
  busy: boolean;
  more: () => void;
  error?: string;
};

export function BacklogEpics({epics, filter, onFilter, onDrop}: {
  epics: EpicList;
  filter?: string;
  onFilter: (id: string | undefined) => void;
  onDrop?: (epic: BoardEpic | null) => void;
}) {
  const {t, number} = useText();
  return (
    <aside className="backlog-epics" aria-label={t('boards.backlog.epics')}>
      <div className="backlog-epics-heading">
        <Icon name="bolt" />
        <h2>{t('boards.backlog.epics')}</h2>
      </div>
      <Notice error={epics.error} />
      <div className="backlog-epic-list">
        <button type="button" className="backlog-epic-filter" aria-pressed={!filter} onClick={() => onFilter(undefined)}>
          {t('boards.backlog.allEpics')}
        </button>
        <button type="button" className="backlog-epic-filter" aria-pressed={filter === 'none'} onClick={() => onFilter('none')}
          onDragOver={onDrop ? (event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'move';
          } : undefined}
          onDrop={onDrop ? (event) => {event.preventDefault(); onDrop(null);} : undefined}
          data-accepts-epic-drop={!!onDrop || undefined}>
          {t('boards.backlog.noEpic')}
        </button>
        {epics.items.map((epic) => {
          const progress = t('boards.backlog.epicProgress', {done: number(epic.done), total: number(epic.total)});
          return (
            <button type="button" className="backlog-epic-filter backlog-epic-entry" key={epic.id}
              aria-pressed={filter === epic.id}
              onClick={() => onFilter(filter === epic.id ? undefined : epic.id)}
              onDragOver={onDrop ? (event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              } : undefined}
              onDrop={onDrop ? (event) => {event.preventDefault(); onDrop(epic);} : undefined}
              data-accepts-epic-drop={!!onDrop || undefined}
            >
              <span className="backlog-epic-key" dir="ltr">{epic.key}</span>
              <strong className="issue-extras-epic-tag">
                {epic.epicColor && <EpicSwatch value={epic.epicColor} />}{epic.epicName ?? epic.title}
              </strong>
              {epic.epicStatus && <span className="issue-status" data-category={epic.epicStatus}>{t(epicStatusLabels[epic.epicStatus])}</span>}
              <span className="backlog-epic-progress">
                <progress value={epic.done} max={Math.max(1, epic.total)} aria-label={progress} />
                <span aria-hidden="true">{t('boards.backlog.epicFraction', {done: number(epic.done), total: number(epic.total)})}</span>
              </span>
            </button>
          );
        })}
        {!epics.items.length && (epics.busy ? <Loading />
          : !epics.error && <p className="backlog-epics-empty">{t('boards.backlog.epicsEmpty')}</p>)}
      </div>
      {epics.hasMore && <div className="backlog-more"><More busy={epics.busy} more={epics.more} /></div>}
    </aside>
  );
}
