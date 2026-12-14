import type {ReactNode} from 'react';
import type {BoardColumn, BoardOverview} from '@taskcup/shared';
import {useText} from '../../i18n';

type Count = BoardOverview['columns'][number];

export function BoardRow({name, count, mobileCount, collapsed, toggle, children}: {
  name?: string; count: number; mobileCount?: number; collapsed: boolean; toggle: () => void; children: ReactNode;
}) {
  const {t, number} = useText();
  return (
    <>
      {name && <h3 className="board-lane" data-mobile-visible={mobileCount === undefined || mobileCount > 0}><button type="button" className="board-lane-toggle"
        aria-expanded={!collapsed} onClick={toggle}><span className="board-lane-chevron" aria-hidden="true" />{name}
        <span className="board-lane-total">{t('boards.viewCardCount', {count: number(count)})}</span>
        <span className="board-lane-mobile-count">{t('boards.viewCardCount', {count: number(mobileCount ?? count)})}</span></button></h3>}
      {(!name || !collapsed) && children}
    </>
  );
}

export function ColumnHeading({column, count, tone, action, metric, mobileVisible}: {
  column: BoardColumn; count?: Count; tone?: string; action?: ReactNode; metric?: string; mobileVisible?: boolean;
}) {
  const {t, number} = useText();
  const points = count?.points ?? 0;
  const underLimit = count !== undefined && column.wipMinimum != null && count.wipCount < column.wipMinimum;
  return (
    <header className="board-column-heading" data-tone={tone} data-mobile-visible={mobileVisible} data-wip={count?.overLimit || underLimit || undefined}>
      <div>
        <h3 tabIndex={-1} data-board-heading data-board-column={column.id}>{column.name}</h3>
        {count && <span className="board-column-count" title={t('boards.viewCardCount', {count: number(count.count)})}>
          {number(count.count)}
        </span>}
      </div>
      <div className="board-column-metrics">
        <span>{metric ?? t('boards.viewPointsTotal', {points: number(points)})}</span>
        {count && (column.wipLimit !== null || column.wipMinimum != null) && (
          <span className="board-wip" title={count.overLimit ? t('boards.viewExceedsWip') : underLimit ? t('boards.viewBelowWip') : undefined}>
            {column.wipMinimum != null && column.wipLimit !== null
              ? t('boards.viewWipRange', {count: number(count.wipCount), minimum: number(column.wipMinimum), limit: number(column.wipLimit)})
              : column.wipMinimum != null ? t('boards.viewWipMinimum', {count: number(count.wipCount), minimum: number(column.wipMinimum)})
                : t('boards.viewWipUsage', {count: number(count.wipCount), limit: number(column.wipLimit!)})}
            {count.overLimit && <span className="sr-only">{t('boards.viewExceedsWip')}</span>}
            {underLimit && <span className="sr-only">{t('boards.viewBelowWip')}</span>}
          </span>
        )}
      </div>
      {action}
    </header>
  );
}
