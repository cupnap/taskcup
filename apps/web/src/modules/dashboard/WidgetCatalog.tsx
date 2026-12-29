import {useId, useState} from 'react';
import type {DashboardWidget} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';
import {newId} from '../../ui/id';
import {DashboardChartPrompt} from '../ai-drafts/DashboardChartPrompt';
import {IssueDialog} from '../issues/common';
import {configureWidget} from './WidgetConfiguration';
import {catalogKinds, widgetCatalog, widgetGroups, type CatalogKind} from './widget-catalog';

function CatalogRow({kind, choose}: {kind: CatalogKind; choose: () => void}) {
  const {t} = useText();
  const id = useId();
  return <li>
    <span className="dashboard-catalog-icon"><Icon name={widgetCatalog[kind].icon} /></span>
    <span className="dashboard-catalog-text">
      <b id={id + 'name'}>{t(`dashboard.${kind}`)}</b>
      <small id={id + 'about'}>{t(`dashboard.about.${kind}`)}</small>
    </span>
    <button type="button" className="btn" id={id + 'add'} aria-labelledby={`${id}add ${id}name`} aria-describedby={id + 'about'}
      onClick={choose}>{t('dashboard.add')}</button>
  </li>;
}

export function WidgetCatalog({column, dashboardId, add, configure, close}: {
  column: number; dashboardId: string; close: () => void;
  add: (widget: DashboardWidget) => void; configure: (widget: DashboardWidget) => void;
}) {
  const {t, locale} = useText();
  const id = useId();
  const [search, setSearch] = useState('');
  const needle = search.trim().toLocaleLowerCase(locale);
  const found = catalogKinds.filter(kind =>
    `${t(`dashboard.${kind}`)} ${t(`dashboard.about.${kind}`)}`.toLocaleLowerCase(locale).includes(needle));
  function choose(kind: CatalogKind) {
    const widget = configureWidget(kind, newId(), column);
    if (widgetCatalog[kind].ready) add(widget);
    else configure(widget);
  }
  return <IssueDialog title={t('dashboard.addWidget')} close={close} className="dashboard-catalog">
    <input type="search" data-initial-focus value={search} aria-label={t('dashboard.findWidget')} placeholder={t('dashboard.findWidget')}
      onChange={event => setSearch(event.target.value)} />
    <DashboardChartPrompt dashboardId={dashboardId} apply={generated => configure({...generated, id: newId(), column})} />
    {widgetGroups.map(group => {
      const kinds = found.filter(kind => widgetCatalog[kind].group === group);
      return kinds.length > 0 && <section key={group} aria-labelledby={id + group}>
        <h3 id={id + group}>{t(`dashboard.group.${group}`)}</h3>
        <ul>{kinds.map(kind => <CatalogRow key={kind} kind={kind} choose={() => choose(kind)} />)}</ul>
      </section>;
    })}
    <p role="status" className="muted">{!found.length && t('dashboard.widgetNotFound')}</p>
  </IssueDialog>;
}
