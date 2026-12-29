import {useRef} from 'react';
import type {DashboardWidget} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';

export type Placement = { column: number; before?: string };
export const widgetHandleId = (id: string) => 'dashboard-widget-move-' + id;

export function DashboardMenu({
  isDefault, disabled, onDefault, onDelete, onCopy,
}: {
  isDefault: boolean; disabled: boolean; onDefault?: () => void; onDelete?: () => void; onCopy: () => void;
}) {
  const { t } = useText();
  const menu = useRef<HTMLDetailsElement>(null);
  return (
    <details className="actions dashboard-menu" ref={menu}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}
      onKeyDown={event => {
        if (event.key === 'Escape' && event.currentTarget.open) {
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }
      }}>
      <summary className="btn" aria-label={t('dashboard.settings')}>
        <Icon name="dots" />
      </summary>
      <div className="popover">
        <button type="button" onClick={() => {
          if (menu.current) menu.current.open = false;
          onCopy();
        }}><Icon name="copy" />{t('dashboard.copy')}</button>
        {onDefault && <button type="button" disabled={disabled} onClick={() => {
          if (menu.current) menu.current.open = false;
          onDefault();
        }}>
          <Icon name="bookmark" />{t(isDefault ? 'dashboard.clearDefault' : 'dashboard.makeDefault')}
        </button>}
        {onDelete && <button type="button" onClick={() => {
          if (menu.current) menu.current.open = false;
          onDelete();
        }}>
          <Icon name="archive" />{t('dashboard.delete')}
        </button>}
      </div>
    </details>
  );
}

export function WidgetTools({
  widget, totalColumns, siblings, move, edit, remove, drag,
}: {
  widget: DashboardWidget; totalColumns: number; siblings: DashboardWidget[];
  move: (place: Placement) => void; edit: () => void; remove: () => void;
  drag: (id: string | undefined) => void;
}) {
  const { t } = useText();
  const menu = useRef<HTMLDetailsElement>(null);
  const handleId = widgetHandleId(widget.id);
  const title = t(`dashboard.${widget.kind}`);
  const index = siblings.findIndex(item => item.id === widget.id);
  const movements = [
    { label: 'moveUp', possible: index > 0, column: widget.column, before: siblings[index - 1]?.id },
    { label: 'moveDown', possible: index < siblings.length - 1, column: widget.column, before: siblings[index + 2]?.id },
    { label: 'moveLeft', possible: widget.column > 0, column: widget.column - 1 },
    { label: 'moveRight', possible: widget.column < totalColumns - 1, column: widget.column + 1 },
  ] as const;

  return (
    <>
      <details className="actions dashboard-move" ref={menu}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.currentTarget.open = false;
            event.currentTarget.querySelector('summary')?.focus();
          }
        }}>
        <summary id={handleId} className="icon-btn" draggable aria-label={t('dashboard.move', { name: title })}
          title={t('dashboard.move', { name: title })}
          onDragStart={event => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('application/x-taskcup-widget', widget.id);
            drag(widget.id);
            if (menu.current) menu.current.open = false;
          }}
          onDragEnd={() => drag(undefined)}>
          <Icon name="menu" />
        </summary>
        <div className="popover">
          {movements.map(({ label, possible, ...place }) => (
            <button key={label} type="button" disabled={!possible} onClick={() => {
              if (menu.current) menu.current.open = false;
              move(place);
              requestAnimationFrame(() => document.getElementById(handleId)?.focus());
            }}>{t(`dashboard.${label}`)}</button>
          ))}
        </div>
      </details>
      <button type="button" className="icon-btn" aria-label={t('dashboard.editWidget')} title={t('dashboard.editWidget')} onClick={edit}>
        <Icon name="settings" />
      </button>
      <button type="button" className="icon-btn dashboard-remove-widget" aria-label={t('dashboard.removeWidget')}
        title={t('dashboard.removeWidget')} onClick={remove}>
        <Icon name="close" />
      </button>
    </>
  );
}
