import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Outlet, useLocation } from 'react-router-dom';
import type { About, Project, SidebarSection } from '@taskcup/shared';
import { useSession } from '../../session';
import { useText } from '../../i18n';
import { administrationSection, currentItem, sidebarMenus } from '../../navigation';
import { hasAction } from '../../feature';
import { features } from '../../registry';
import { Avatar, Logo, Notice, ProjectMark } from '../../ui/components';
import { Icon } from '../../ui/icon';
import { useResource, useTask } from '../../ui/hooks';
import {useSteadyPages} from '../../ui/steady-reads';
import { ShellProject } from './shell-project';
import { HeaderContext, ProjectBreadcrumbs, WorkspaceBreadcrumbs } from './header-context';
import {NetworkWarning} from '../policies/NetworkWarning';
import {SiteAnnouncement} from '../admin-settings/presentation';
import {SiteOnboarding} from '../admin-settings/Onboarding';
import { AdminGate } from '../mfa/AdminGate';
import { InviteMenuLink } from '../identity/InvitePeople';
import { clearIssueLink, rememberIssueLink } from '../oauth/login-return';
import { SidebarShortcuts } from '../projects/ProjectShortcuts';
import { KeyboardProvider } from '../keyboard/commands';
import { WorkspaceCommands } from '../keyboard/WorkspaceCommands';
import {InstallMenu} from '../pwa/InstallMenu';
import {OfflineBanner} from '../pwa/OfflineBanner';
import {SidebarResizer, SidebarShortcut, SidebarToggle, sidebarId, useSidebarPanel, type SidebarPanel} from './SidebarPanel';
import { ArchiveIssuePath, ProjectArchiveBanner, ShellReadOnly } from './project-archive';
import {customizableSidebarItem, SidebarPreferences} from '../views/SidebarPreferences';
import {useNavigationState} from '../views/navigation-state';
import {DemoBanner, useDemoMode} from '../demo/Demo';
import {aboutPath, SidebarVersion, VersionMenuLink} from '../about/version';
import {NotificationBell} from '../notifications/NotificationBell';

const demoSections = new Set<SidebarSection>(['allProjects', 'dashboards', 'boards', 'search', 'projects']);

function Sidebar({
  close,
  toggle,
  project,
  about,
}: {
  close?: () => void;
  toggle?: ReactNode;
  project?: Project;
  about?: About;
}) {
  const { user, projectVersion } = useSession();
  const demo = useDemoMode();
  const {sidebar} = useNavigationState();
  const showProjects = demo || !sidebar || sidebar.sections.includes('projects');
  const list = useSteadyPages<Project>(user && showProjects ? '/projects' : null, projectVersion);
  const stars = useSteadyPages<Project>(!demo && showProjects && user?.actions?.includes('projects.star') ? '/projects?starred=true' : null,projectVersion);
  const favourites = stars.items.filter(item => item.starred);
  const { t } = useText();
  const { pathname } = useLocation();
  const menus = sidebarMenus(features, user?.actions, project?.actions);
  const current = currentItem(menus.administration.flatMap(({ items }) => items), pathname);
  const sidebarLinks: Partial<Record<SidebarSection, ReactNode>> = {};
  const extraLinks: ReactNode[] = [];
  for (const item of menus.workspace) {
    const section = customizableSidebarItem(item.to);
    if (demo && (!section || !demoSections.has(section))) continue;
    const link = <NavLink end className="side-link" key={item.to} to={item.to}>
      <Icon name={item.icon} />{t(item.label)}
    </NavLink>;
    if (section) sidebarLinks[section] = link;
    else extraLinks.push(link);
  }
  const others = list.items.filter(item => !item.starred);
  sidebarLinks.projects = (favourites.length > 0 || others.length > 0) && <>
    {favourites.length > 0 && <>
      <p className="nav-heading project-group">{t('projects.starredProjects')}</p>
      {favourites.map(item => <ProjectSidebarLink key={item.id} project={item} />)}
      {stars.hasMore && <button className="text-btn" type="button" onClick={stars.more} disabled={stars.busy}>{t('workspace.more')}</button>}
    </>}
    {others.length > 0 && <>
      <p className="nav-heading project-group">{t('workspace.yourProjects')}</p>
      {others.map(item => <ProjectSidebarLink key={item.id} project={item} />)}
      {list.hasMore && <button className="text-btn" type="button" disabled={list.busy} onClick={list.more}>
        {t('workspace.more')}
      </button>}
    </>}
  </>;
  return (
    <>
      <div className="side-head">
        <Logo to={demo ? '/boards' : '/'} />
        {toggle}
        {close && (
          <button
            className="icon-btn"
            onClick={close}
            aria-label={t('workspace.close')}
          >
            <Icon name="close" />
          </button>
        )}
      </div>
      <div className="side-scroll">
        <nav className="side-nav" aria-label={t('workspace.mainNav')}>
          <p className="nav-heading">{t('workspace.workspace')}</p>
          {demo ? Array.from(demoSections, section => <Fragment key={section}>{sidebarLinks[section]}</Fragment>) : <>
            <SidebarPreferences links={sidebarLinks} />
            {extraLinks}
            {hasAction('plugins.request.read',user?.actions) && <NavLink className="side-link" to="/plugins">
              <Icon name="puzzle" />{t('plugins.apps')}
            </NavLink>}
            <SidebarShortcuts project={project} />
          </>}
          <Notice error={list.error ?? stars.error} />
        </nav>
        {!demo && menus.administration.length > 0 && (
          <nav className="admin-nav" aria-label={t('workspace.admin')}>
            <p className="nav-heading">{t('workspace.admin')}</p>
            {menus.administration.map(({ group, items }) => (
              <section className="admin-group" key={group}>
                <p className="nav-heading admin-group-heading">{t(`workspace.group.${group}`)}</p>
                {items.map((item) => (
                  <Link
                    className={item === current ? 'side-link active' : 'side-link'}
                    aria-current={item === current ? 'page' : undefined}
                    key={item.to}
                    to={item.to}
                  >
                    <Icon name={item.icon} />
                    {t(item.label)}
                  </Link>
                ))}
              </section>
            ))}
          </nav>
        )}
      </div>
      <SidebarVersion about={about} />
    </>
  );
}
function DesktopSidebar({panel, project, about}: {panel: SidebarPanel; project?: Project; about?: About}) {
  return <aside className="sidebar" id={sidebarId} ref={panel.panel} data-peek={panel.peek || undefined} {...panel.hover}>
    <Sidebar project={project} about={about} toggle={!panel.hidden && <SidebarToggle panel={panel} />} />
    <SidebarResizer panel={panel.panel} width={panel.width} />
  </aside>;
}

function ProjectSidebarLink({project}: {project: Project}) {
  return <NavLink className="side-link project-link" to={'/projects/' + project.id}>
    <ProjectMark value={project.key} avatar={project.avatar} />
    <span title={project.name}>{project.name}</span>
  </NavLink>;
}

function WorkspaceHelpLinks({enabled, open}: {enabled: boolean; open: () => void}) {
  const { t } = useText();
  return <>
    <WorkspaceHelpButton enabled={enabled} open={open}/>
    <a href="/THIRD-PARTY-NOTICES.txt" download>
      <Icon name="info" />
      {t('workspace.thirdPartyNotices')}
    </a>
  </>;
}

export function Shell() {
  const [project, setProject] = useState<Project>();
  const { user, signOut, required } = useSession();
  const demo = useDemoMode();
  const {data: about} = useResource<About>(user && !user.anonymous && !demo ? '/about' : null);
  const { t } = useText();
  const { pathname, search, hash } = useLocation();
  const path=pathname+search+hash;
  const dialog = useRef<HTMLDialogElement>(null);
  const sidebar = useSidebarPanel();
  const [drawerOpen, setDrawer] = useState(false);
  const [headerContext, setHeaderContext] = useState<HTMLDivElement | null>(null);
  const [archivedIssuePath, setArchivedIssuePath] = useState<string>();
  const menu = useRef<HTMLDetailsElement>(null);
  const main = useRef<HTMLElement>(null);
  const previous = useRef(pathname);
  const task = useTask();
  useEffect(()=>{
    if (!user || user.anonymous) rememberIssueLink(path);
    else clearIssueLink(path);
  },[user,path]);
  useEffect(() => {
    dialog.current?.close();
    menu.current?.removeAttribute('open');
    if (previous.current !== pathname) main.current?.focus();
    previous.current = pathname;
  }, [pathname]);
  useEffect(() => {
    function dismiss(event: MouseEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target))
        menu.current?.removeAttribute('open');
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]') && menu.current?.open) {
        menu.current.open = false;
        menu.current.querySelector('summary')?.focus();
      }
    }
    document.addEventListener('click', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('click', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, []);
  if (!user) return <Navigate replace to={required ? '/setup' : '/login'} />;
  const adminSection = administrationSection(features, pathname);
  const section = pathname === '/profile' ? 'workspace.profile' : pathname === aboutPath ? 'about.title' : 'workspace.projects';
  return <KeyboardProvider key={user.id}>
    <WorkspaceCommands project={project}>{({launch, openHelp, enabled}) => (
    <div className="application" data-sidebar={sidebar.hidden ? 'hidden' : undefined} style={sidebar.style}>
      <SidebarShortcut toggle={sidebar.toggle} />
      <a className="skip" href="#main">
        {t('workspace.skip')}
      </a>
      <DesktopSidebar panel={sidebar} project={project} about={about} />
      <dialog
        className="mobile-drawer"
        ref={dialog}
        onClose={() => setDrawer(false)}
        aria-label={t('workspace.mainNav')}
        onClick={(event) => {
          if (event.target === dialog.current) dialog.current.close();
        }}
      >
        {drawerOpen && (
          <div className="drawer-body">
            <Sidebar project={project} about={about} close={() => dialog.current?.close()} />
          </div>
        )}
      </dialog>
      <div className="work-area">
        <header className="topbar">
          <button
            className="icon-btn mobile-toggle"
            onClick={() => {
              setDrawer(true);
              dialog.current?.showModal();
            }}
            aria-label={t('workspace.openMenu')}
          >
            <Icon name="menu" />
          </button>
          {sidebar.hidden && <><SidebarToggle panel={sidebar} /><Logo to={demo ? '/boards' : '/'} /></>}
          <div className="header-context" ref={setHeaderContext} />
          {project ? <ProjectBreadcrumbs project={project} /> : adminSection ?
            <WorkspaceBreadcrumbs administration group={adminSection.group} section={adminSection.item.label} /> : <div className="crumb">
            <Icon name="layers" />
            <span>{t('workspace.workspace')}</span>
            <Icon name="chevron" />
            <b>{t(section)}</b>
          </div>}
          <div className="toolbar-slots">
            <ShellReadOnly.Provider value={project?.archived || archivedIssuePath === pathname}>
              {features.map((f, i) => (
                <span key={i}>
                  {f.searchSlot}
                  {f.createSlot}
                </span>
              ))}
              {!user.anonymous && (demo ? <NotificationBell/> : features.map((f, i) => <Fragment key={i}>{f.toolbarSlot}</Fragment>))}
            </ShellReadOnly.Provider>
            {launch}
          </div>
          {user.anonymous ? <Link className="btn" to="/login">{t('identity.signIn')}</Link> : <details className="user-menu" ref={menu}>
            <summary>
              <Avatar name={user.name} src={user.avatar} />
              <span className="user-menu-name" title={user.name}>{user.name}</span>
              <Icon name="down" />
              <span className="sr-only">{t('workspace.menu')}</span>
            </summary>
            <div className="popover">
              <p className="menu-user">{user.name}</p>
              {!demo && <><Link to="/profile"><Icon name="profile" />{t('workspace.profile')}</Link>
                <InviteMenuLink /><InstallMenu /></>}
              <WorkspaceHelpLinks enabled={enabled} open={() => showWorkspaceHelp(menu.current,openHelp)}/>
              {!demo && <VersionMenuLink about={about} />}
              <button
                onClick={() => void task.run(signOut)}
                disabled={task.busy}
              >
                <Icon name="logout" />
                {t('workspace.logout')}
              </button>
            </div>
          </details>}
        </header>
        {!user.anonymous && !demo && <OfflineBanner/>}
        <DemoBanner key={user.id} locale={user.language} />
        <SiteAnnouncement signedIn={!user.anonymous}/>
        {!demo && features.map((feature,index)=><Fragment key={index}>{feature.announcementSlot}</Fragment>)}
        {!demo && <SiteOnboarding key={user.id} active={!user.anonymous}/>}
        <main id="main" tabIndex={-1} ref={main} className="content">
          <Notice {...task} />
          {project?.archived && <ProjectArchiveBanner />}
          <ArchiveIssuePath.Provider value={setArchivedIssuePath}>
            <HeaderContext.Provider value={headerContext}>
              <AdminGate adminPage={pathname.startsWith('/admin/') && hasAction('mfa.admin.verify', user.actions)}>
                {pathname.startsWith('/admin/') && hasAction('policies.manage', user.actions) && <NetworkWarning/>}
                <ShellProject.Provider value={setProject}><Outlet /></ShellProject.Provider>
              </AdminGate>
            </HeaderContext.Provider>
          </ArchiveIssuePath.Provider>
        </main>
      </div>
    </div>
    )}</WorkspaceCommands>
  </KeyboardProvider>;
}


function showWorkspaceHelp(menu:HTMLDetailsElement|null,open:() => void) {
  if (menu) menu.open = false;
  menu?.querySelector('summary')?.focus();
  open();
}

function WorkspaceHelpButton({enabled,open}:{enabled:boolean;open:() => void}) {
  const {t} = useText();
  return <button type="button" aria-haspopup="dialog" aria-keyshortcuts={enabled ? 'Shift+/' : undefined} onClick={open}>
    <Icon name="info" />
    {t('keyboard.help')}
  </button>;
}
