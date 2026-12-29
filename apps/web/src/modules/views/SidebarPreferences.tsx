import {Fragment, useRef, useState, type ReactNode} from 'react';
import {Link} from 'react-router-dom';
import type {NavigationEntry, Page, SidebarSection} from '@taskcup/shared';
import {sidebarSectionSchema, sidebarSectionsSchema} from '@taskcup/shared';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {useCalmValue} from '../../ui/calm-value';
import {useSteadyResource} from '../../ui/steady-reads';
import {Icon} from '../../ui/icon';
import {issuePage} from '../issues/api';
import {navigationHref, useNavigationState} from './navigation-state';
import {SectionEditor} from './SectionEditor';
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
  const rows = useRef<HTMLDivElement>(null);
  const result = useSteadyResource<Page<NavigationEntry>>('/views/navigation?' + new URLSearchParams({mode, limit: '5'}), version);
  const recent = useRecentIssueResource(mode === 'recent');
  const issues = useCalmValue(recent.data, rows, '.side-scroll');
  const places = useCalmValue(result.data, rows, '.side-scroll');
  return <div ref={rows}>
    {issues?.items.map(item => <Link className="side-link views-side-link" key={item.id} title={item.key + ' ' + item.title}
      to={issuePage(item.key)}><Icon name="file" /><span>{item.key} {item.title}</span></Link>)}
    {places?.items.map(item => <Link className="side-link views-side-link" key={item.kind + item.id} title={item.name}
      to={navigationHref(item)}><Icon name={mode === 'starred' ? 'star' : 'clock'} /><span>{item.name}</span></Link>)}
  </div>;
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
    {open && <SectionEditor title={t('views.customizeSidebar')} current={current} close={() => show(false)}
      items={available.map(id => ({id, label: t(labels[id])}))}
      save={async sections => setSidebar(await send<Preferences>('/views/sidebar', 'PUT', sidebarSectionsSchema, {sections}))} />}
  </>;
}
