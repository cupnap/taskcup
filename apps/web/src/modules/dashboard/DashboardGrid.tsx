import {useState, type DragEvent} from 'react';
import {dashboardWidgetSchema, type Dashboard, type DashboardCreate, type DashboardWidget} from '@taskcup/shared';
import {useText} from '../../i18n';
import type {useDashboardData} from './api';
import {WidgetTools, type Placement} from './DashboardTools';
import {WidgetData} from './WidgetData';

type Layout = Pick<DashboardCreate, 'columns' | 'widgets'>;

export const widgetsByColumn = ({columns, widgets}: Layout) =>
  Array.from({length: columns}, (_, column) => widgets.filter(widget => widget.column === column));

function hasSameData(current: DashboardWidget, previous: DashboardWidget | undefined) {
  if (!previous) return false;
  if (current === previous) return true;
  return JSON.stringify(dashboardWidgetSchema.parse({ ...current, column: 0 }))
    === JSON.stringify(dashboardWidgetSchema.parse({ ...previous, column: 0 }));
}

export function DashboardGrid({dashboard, layout, editing, results, retry, move, edit, remove}: {
  dashboard: Dashboard; layout: Layout; editing: boolean;
  move: (id: string, place: Placement) => void; edit: (widget: DashboardWidget) => void; remove: (id: string) => void;
} & ReturnType<typeof useDashboardData>) {
  const {number, t} = useText();
  const [dragged, setDragged] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const persisted = new Map(dashboard.widgets.map(widget => [widget.id, widget]));

  function drag(id: string | undefined) {
    setDragged(id);
    if (!id) setHovered(undefined);
  }
  function drop(event: DragEvent<HTMLElement>, place: Placement) {
    const id = event.dataTransfer.getData('application/x-taskcup-widget');
    if (!editing || !id) return;
    event.preventDefault();
    event.stopPropagation();
    move(id, place);
    drag(undefined);
  }
  function allowDrop(event: DragEvent<HTMLElement>, target: string) {
    if (!dragged) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setHovered(target);
  }

  return (
    <div className="dashboard-grid" data-columns={layout.columns} data-editing={editing}>
      {widgetsByColumn(layout).map((widgets, column) => (
        <section key={column} className="dashboard-column" aria-label={t('dashboard.column', { number: number(column + 1) })}
          onDragOver={event => allowDrop(event, 'column-' + column)}
          onDrop={event => drop(event, { column })} data-hover={hovered === 'column-' + column}>
          {widgets.map((widget, index) => {
            const same = hasSameData(widget, persisted.get(widget.id));
            return (
              <div key={widget.id} className="dashboard-widget-placement"
                data-dragged={dragged === widget.id} data-hover={hovered === widget.id && dragged !== widget.id}
                onDragOver={event => allowDrop(event, widget.id)}
                onDrop={event => {
                  const bounds = event.currentTarget.getBoundingClientRect();
                  const before = event.clientY < bounds.top + bounds.height / 2 ? widget.id : widgets[index + 1]?.id;
                  drop(event, { column, before });
                }}>
                <WidgetData dashboardId={dashboard.id} widget={widget} data={same ? results?.get(widget.id) : undefined} pending={!same}
                  retry={() => retry(widget.id)} retryFavoriteCount={filterId => retry(widget.id, filterId)}
                  tools={editing && <WidgetTools widget={widget} siblings={widgets} totalColumns={layout.columns}
                    move={place => move(widget.id, place)} edit={() => edit(widget)}
                    remove={() => remove(widget.id)} drag={drag} />} />
              </div>
            );
          })}
          {editing && <div className="dashboard-column-drop">{t('dashboard.drop')}</div>}
        </section>
      ))}
    </div>
  );
}
