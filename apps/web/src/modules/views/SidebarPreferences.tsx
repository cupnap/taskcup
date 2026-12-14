import {Fragment, useEffect, useState, type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import type {NavigationEntry, Page, SidebarSection} from '@taskcup/shared';
import {sidebarSectionSchema, sidebarSectionsSchema} from '@taskcup/shared';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {SecurityDialog} from '../mfa/Dialog';
import {issuePage} from '../issues/api';
import {navigationHref, useNavigationState} from './navigation-state';
import {useRecentIssueResource} from './visible-issues';

const sections = sidebarSectionSchema.options;
const labels: Record<SidebarSection, MessageKey> = {
  work: 'views.work', allProjects: 'workspace.allProjects', dashboards: 'dashboard.title', boards: 'boards.tab',
  search: 'query.title', starred: 'views.starred', recent: 'views.recent', projects: 'workspace.yourProjects',
};
const destinations: Partial<Record<SidebarSection, string>> = {
  work: '/your-work', allProjects: '/projects', dashboards: '/dashboards', boards: '/boards', search: '/search',
};
export function customizableSidebarItem(path: string) {
  return Object.entries(destinations).find(([, value]) => value === path)?.[0] as SidebarSection | undefined;
}
type Preferences = {sections: SidebarSection[]};

function SidebarLinks({mode}: {mode: 'recent' | 'starred'}) {
  const {version} = useNavigationState();
  const result = useResource<Page<NavigationEntry>>('/views/navigation?' + new URLSearchParams({mode, limit: '5'}));
  const issues = useRecentIssueResource(mode === 'recent');
  const refreshItems = result.refresh;
  useEffect(() => {
    if (version) refreshItems();
  }, [version, refreshItems]);
  return <>
    {issues.data?.items.map(item => <Link className="side-link views-side-link" key={item.id} title={item.key + ' ' + item.title}
      to={issuePage(item.key)}><Icon name="file" /><span>{item.key} {item.title}</span></Link>)}
    {result.data?.items.map(item => <Link className="side-link views-side-link" key={item.kind + item.id} title={item.name}
      to={navigationHref(item)}><Icon name={mode === 'starred' ? 'star' : 'clock'} /><span>{item.name}</span></Link>)}
  </>;
}

function SidebarEditor({current, available, close, changed}: {
  current: SidebarSection[]; available: SidebarSection[]; close: () => void; changed: (value: Preferences) => void;
}) {
  const {t} = useText();
  const [order, setOrder] = useState([...current, ...available.filter(item => !current.includes(item))]);
  const [visible, setVisible] = useState(current);
  const task = useTask();

  function move(index: number, by: number) {
    const next = [...order];
    [next[index], next[index + by]] = [next[index + by]!, next[index]!];
    setOrder(next);
  }

  return <SecurityDialog title={t('views.customizeSidebar')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => {
        const value = await send<Preferences>('/views/sidebar', 'PUT', sidebarSectionsSchema,
          {sections: order.filter(item => visible.includes(item))});
        changed(value);
        close();
      });
    }}>
      {order.map((item, index) => <div className="views-sidebar-setting" key={item}>
        <label><input type="checkbox" checked={visible.includes(item)} onChange={event =>
          setVisible(event.target.checked ? [...visible, item] : visible.filter(entry => entry !== item))} />
          {t(labels[item])}
        </label>
        <button className="icon-btn views-up" type="button" disabled={index === 0}
          aria-label={t('views.sectionUp', {name: t(labels[item])})} onClick={() => move(index, -1)}><Icon name="down" /></button>
        <button className="icon-btn" type="button" disabled={index === order.length - 1}
          aria-label={t('views.sectionDown', {name: t(labels[item])})} onClick={() => move(index, 1)}><Icon name="down" /></button>
      </div>)}
      <Notice error={task.error} />
      <div className="views-sidebar-actions">
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
      </div>
    </form>
  </SecurityDialog>;
}

export function SidebarPreferences({links}: {links: Partial<Record<SidebarSection, ReactNode>>}) {
  const {user} = useSession();
  const {t} = useText();
  const read = user?.actions?.includes('views.personal.read');
  const write = user?.actions?.includes('views.personal.write');
  const {sidebar, setSidebar} = useNavigationState();
  const [open, show] = useState(false);
  const available = sections.filter(item => item === 'starred' || item === 'recent' || item in links);
  const current = (sidebar?.sections ?? sections).filter(item => available.includes(item));
  return <>
    {(read ? current : sections).map(section => <Fragment key={section}>
      {read && (section === 'starred' || section === 'recent') ? <>
        <Link className="nav-heading project-group views-sidebar-group" to={'/your-work?section=' + section}>
          {t(labels[section])}
        </Link>
        <SidebarLinks mode={section} />
      </> : links[section]}
    </Fragment>)}
    {write && <button className="side-link views-sidebar-settings" type="button" disabled={!sidebar} onClick={() => show(true)}>
      <Icon name="settings" />{t('views.customizeSidebar')}
    </button>}
    {open && <SidebarEditor current={current} available={available} close={() => show(false)} changed={setSidebar} />}
  </>;
}
