import {BacklogDraftAction} from '../ai-drafts/BacklogDraft';
import {ProjectInsights} from '../ai-drafts/ProjectInsights';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  maxProjectKeyLength, projectKeySchema, projectKeyExpression, projectKeyInputPattern, updateProjectSchema,
  type ProjectKeyPolicy,
  type Action,
  type Member,
  type RosterMember,
  type Project,
  type ProjectRole,
  memberSchema,
} from '@taskcup/shared';
import {
  Link,
  NavLink,
  Navigate,
  Outlet,
  matchRoutes,
  useLocation,
  useNavigate,
  useOutletContext,
  useParams,
} from 'react-router-dom';
import { command, send } from '../../client';
import { useProjectEvents } from '../../realtime';
import { Shell } from '../workspace/Shell';
import { hasAction } from '../../feature';
import { projectNavigation } from '../../navigation';
import { features } from '../../registry';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import {
  Avatar,
  Badge,
  Field,
  Input,
  Loading,
  Notice,
  ProjectMark,
} from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { projectAccessLabel } from './access-label';
import { UserSelect } from './UserSelect';
import {PluginProjectTabs} from '../plugin-host/PluginSlots';
import {PersonProfile} from './PersonProfile';
import {AccessMode, AvatarPicker, CategoryPicker, DefaultAssignee, ProjectType, projectFeatureEnabled, projectPageAvailable, routeFeature} from './project-configuration';
import {VisitedStar} from '../views/NavigationStar';
import {ProjectSummary} from '../views/Summary';
import {usePageTitle} from '../admin-settings/presentation';
import {useDemoMode} from '../demo/Demo';
import {demoProjectPageVisible} from '../demo/navigation';
import './project-layout.css';

export type ProjectContext = { project: Project; refresh: () => void; base: string };
const roles: ProjectRole[] = ['admin', 'member', 'viewer'];

export function ProjectLayout() {
  const { t } = useText();
  const { id } = useParams();
  const { user, refreshProjects } = useSession();
  const demo = useDemoMode();
  const base = '/projects/' + encodeURIComponent(id ?? '');
  const { pathname, search, hash } = useLocation();
  const alias = projectKeySchema.safeParse(id).success;
  const [menuOpen, setMenu] = useState(false);
  const settingsNav = useRef<HTMLElement>(null);
  // A long settings list opens around the current page on narrow screens.
  useEffect(() => {
    if (menuOpen) settingsNav.current?.querySelector('a.active')?.scrollIntoView?.({block: 'center'});
  }, [menuOpen]);
  useEffect(() => setMenu(false), [pathname]);
  const tabRow = useRef<HTMLElement>(null);
  const pages = features.flatMap((feature) => feature.projectPages ?? []);
  const match = matchRoutes(
    pages.filter(page => demoProjectPageVisible(page.path,demo)).map((page) => ({
      path: '/projects/:id/' + page.path,
      permission: page.permission,
      label: page.label,
      contextPath: page.contextPath,
      settingsNavigation: page.settingsNavigation,
    })),
    pathname,
  );
  const permission = match?.[0]?.route.permission ?? 'project.view';
  const management = permission === 'project.settings.view' || permission === 'project.members.view' ||
    (permission !== 'project.view' && user?.actions?.includes('project.settings.list'));
  const contextPath = match?.[0]?.route.contextPath;
  const endpoint = alias ? '/projects/by-key/' + encodeURIComponent(id!) :
    contextPath ? base + '/' + contextPath : management ? base + '/settings' : base;
  const result = useResource<Project>(user ? endpoint : null);
  const sectionLabel = match?.[0]?.route.label;
  const projectName = result.error ? undefined : result.data?.name;
  usePageTitle(projectName && sectionLabel ? t(sectionLabel) + ' · ' + projectName : projectName, true);
  const loaded = !!result.data;
  useEffect(() => {
    const row = tabRow.current;
    if (!row) return;
    const revealCurrent = () => {
      const active = row.querySelector('a.active');
      if (!active) return;
      const tab = active.getBoundingClientRect();
      const container = row.getBoundingClientRect();
      if (tab.left < container.left) row.scrollLeft += tab.left - container.left;
      else if (tab.right > container.right) row.scrollLeft += tab.right - container.right;
    };
    revealCurrent();
    const size = new ResizeObserver(revealCurrent);
    size.observe(row);
    return () => size.disconnect();
  }, [pathname, loaded]);
  const subscription = result.data?.actions.includes('project.view')
    ? result.data.id
    : undefined;
  useProjectEvents(
    subscription,
    (event) => {
      if (
        event.type === 'project.updated' ||
        event.type === 'project.archived' || event.type === 'project.trashed' ||
        event.type === 'project.recovered' || event.type === 'permissions.changed' || event.type === 'projects.shortcut.changed'
      ) {
        result.refresh();
        refreshProjects();
      }
    },
    () => {result.refresh(); refreshProjects();},
  );
  if (result.error)
    return (
      <Shell>
        <Notice error={result.error} />
        {!demo && user && id && result.error === 'NOT_FOUND' && <Link className="btn" to={
          '/request-access?' + new URLSearchParams({target: 'project', reference: id})
        }>{t('identity.requestAccess')}</Link>}
      </Shell>
    );
  if (!result.data)
    return (
      <Shell>
        <Loading />
      </Shell>
    );
  const project = result.data;
  if (alias) return <Navigate replace to={pathname.replace(/^\/projects\/[^/]+/, '/projects/' + project.id) + search + hash} />;
  const visiblePages = pages.filter(page => demoProjectPageVisible(page.path,demo) && projectPageAvailable(project,page.path));
  const { tabs, settings } = projectNavigation(visiblePages, user?.actions, project);
  const inSettings = !!match?.[0]?.route.settingsNavigation;
  const section = settings.find((page) => match?.[0]?.route.path === '/projects/:id/' + page.path);
  const feature = routeFeature(match?.[0]?.route.path.replace('/projects/:id/','') ?? '');
  const outlet = demo && !match ? <Navigate to={base} replace /> : feature && !projectFeatureEnabled(project,feature) ? <Notice error="NOT_FOUND" /> : (
    <Outlet
      context={
        {
          project,
          base,
          refresh: () => {
            result.refresh();
            refreshProjects();
          },
        } satisfies ProjectContext
      }
    />
  );
  return (
    <Shell project={project}>
      <div className="project-heading">
        <ProjectMark value={project.key} avatar={project.avatar} />
        <div>
          <code>{project.key}</code>
          <h1>{project.name}</h1>
        </div>
        {project.actions.includes('project.view') && <VisitedStar kind="project" id={project.id} />}
      </div>
      <nav
        className={demo ? 'tabs demo-project-tabs' : 'tabs'}
        ref={tabRow}
        aria-label={t('projects.projectNav')}
        onFocus={(event) => event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' })}
      >
        {tabs.map((tab) => (
          <NavLink
            end={!tab.path}
            key={tab.path}
            to={base + (tab.path ? '/' + tab.path : '')}
          >
            {tab.icon && <Icon name={tab.icon} />}
            {t(tab.label!)}
          </NavLink>
        ))}
        {!demo && <PluginProjectTabs projectId={project.id}/>}
        {settings[0] && (
          <Link
            className={inSettings ? 'active' : undefined}
            aria-current={inSettings ? 'page' : undefined}
            to={base + '/' + settings[0].path}
          >
            <Icon name="settings" />
            {t('projects.settings')}
          </Link>
        )}
      </nav>
      {inSettings && settings.length > 0 ? (
        <div className={menuOpen ? 'project-settings-layout menu-open' : 'project-settings-layout'}>
          <div className="project-settings-side">
          <button
            type="button"
            className="btn project-settings-toggle"
            aria-expanded={menuOpen}
            aria-controls="project-settings-nav"
            onClick={() => setMenu((open) => !open)}
          >
            <Icon name={section?.icon ?? 'settings'} />
            <span>{t(section?.label ?? 'projects.settingsNav')}</span>
            <Icon name="down" />
          </button>
          <nav ref={settingsNav} className="project-settings-nav" id="project-settings-nav" aria-label={t('projects.settingsNav')}>
            {settings.map((page) => (
              <NavLink end key={page.path} to={base + '/' + page.path}>
                {page.icon && <Icon name={page.icon} />}
                <span>{t(page.label!)}</span>
              </NavLink>
            ))}
          </nav>
          </div>
          <div className="project-settings-body">{outlet}</div>
        </div>
      ) : outlet}
    </Shell>
  );
}
export function ProjectRedirect({ to }: { to: string }) {
  const { id } = useParams();
  const { search, hash } = useLocation();
  return <Navigate replace to={'/projects/' + encodeURIComponent(id ?? '') + '/' + to + search + hash} />;
}
export function ProjectPage({
  permission = 'project.view',
  available,
  children,
}: {
  permission?: Action;
  available?: (project: Project) => boolean;
  children: ReactNode;
}) {
  const { project } = useOutletContext<ProjectContext>();
  const { user } = useSession();
  if (!hasAction(permission, user?.actions, project.readActions ?? project.actions)) return <Notice error="FORBIDDEN" />;
  if (available && !available(project)) return <Notice error="NOT_FOUND" />;
  return children;
}
export function Overview() {
  const { project } = useOutletContext<ProjectContext>();
  const { t } = useText();
  const demo = useDemoMode();
  return (
    <>
    {(project.readActions ?? project.actions).includes('issue.view') && <>
      <ProjectSummary />
      {!demo && <ProjectInsights key={project.id} projectId={project.id}/>}
    </>}
    <section className="panel overview">
      <h2>{t('projects.projectDetails')}</h2>
      <dl>
        <div>
          <dt>{t('projects.projectCode')}</dt>
          <dd>
            <code>{project.key}</code>
          </dd>
        </div>
        <div>
          <dt>{t('projects.status')}</dt>
          <dd>
            <Badge
              variant={project.archived ? 'neutral' : 'live'}
              text={t(
                project.archived
                  ? 'projects.archived'
                  : 'projects.activeProject',
              )}
            />
          </dd>
        </div>
        <div>
          <dt>{t('projects.lead')}</dt>
          <dd>{project.leadName}</dd>
        </div>
        <div>
          <dt>{t('projects.access')}</dt>
          <dd>
            {t(projectAccessLabel(project))}
          </dd>
        </div>
        <div><dt>{t('projects.type')}</dt><dd>{t(`projects.type.${project.type ?? 'software'}`)}</dd></div>
        <div><dt>{t('projects.management')}</dt><dd>{t(`projects.management.${project.management ?? 'company'}`)}</dd></div>
        {project.categoryName && <div><dt>{t('projects.category')}</dt><dd>{project.categoryName}</dd></div>}
        {project.url && <div><dt>{t('projects.siteUrl')}</dt><dd><a className="project-overview-url" href={project.url} target="_blank" rel="noreferrer">{project.url}</a></dd></div>}
        <div>
          <dt>{t('projects.description')}</dt>
          <dd className="multiline">
            {project.description || t('projects.noDescription')}
          </dd>
        </div>
      </dl>
      {!demo && <BacklogDraftAction key={project.id} project={project}/>}
    </section>
    </>
  );
}
export function Settings() {
  const context = useOutletContext<ProjectContext>();
  return <SettingsForm key={context.project.id} {...context} />;
}
function SettingsForm({ project, base, refresh }: ProjectContext) {
  const { t } = useText();
  const task = useTask();
  const {user} = useSession();
  const navigate = useNavigate();
  const [lead, setLead] = useState(project.leadId);
  const [key, setKey] = useState(project.key);
  const [type, setType] = useState<NonNullable<Project['type']>>(project.type ?? 'software');
  const [access, setAccess] = useState<NonNullable<Project['accessMode']>>(project.accessMode ?? 'private');
  const [avatar, setAvatar] = useState<string | null>(project.avatar ?? null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const edit = project.actions.includes('project.update');
  const editIdentity = edit && user?.actions?.includes('projects.identity.manage');
  const siteTrash = user?.actions?.includes('projects.trash');
  const trash = siteTrash || (project.management === 'team' && project.actions.includes('projects.trash.team'));
  const policy = useResource<ProjectKeyPolicy>(editIdentity ? '/projects/key-policy' : null);
  const archive = project.archived ? project.actions.includes('project.restore') : edit;
  async function change(data: unknown) {
    await send<Project>(base, 'PATCH', updateProjectSchema, data);
    refresh();
  }
  return (
    <div className="form-column">
      <section className="panel">
        <h2>{t('projects.settingsDetails')}</h2>
        {!edit && (
          <p className="muted">
            <Icon name="lock" />
            {t('projects.readOnly')}
          </p>
        )}
        <form
          className="stack"
          onSubmit={(event) => {
            event.preventDefault();
            if (!edit) return;
            const values = new FormData(event.currentTarget);
            const before = {
              key:project.key, name:project.name, description:project.description, leadId:project.leadId,
              url:project.url ?? null, avatar:project.avatar ?? null, categoryId:project.categoryId ?? null,
              type:project.type ?? 'software', accessMode:project.accessMode ?? 'private',
              defaultAssignee:project.defaultAssignee ?? 'unassigned',
            };
            const after = {
              key:editIdentity ? key : before.key, name:values.get('name'), description:values.get('description'), leadId:lead,
              url:values.get('url') || null, avatar, categoryId:editIdentity ? values.get('categoryId') || null : before.categoryId,
              type, accessMode:access, defaultAssignee:values.get('defaultAssignee'),
            } satisfies Record<keyof typeof before, unknown>;
            const updated = Object.fromEntries(Object.keys(before).flatMap(field => {
              const name = field as keyof typeof before;
              return before[name] === after[name] ? [] : [[name, after[name]]];
            }));
            void task.run(async () => {
              if (Object.keys(updated).length) await change(updated);
            },'workspace.saved');
          }}
        >
          <Input
            label={t('projects.projectName')}
            name="name"
            defaultValue={project.name}
            maxLength={120}
            readOnly={!edit}
            required
          />
          <Field label={t('projects.key')} hintText={policy.data && t('projects.keyHelp',{
            max:String(policy.data.projectKeyMaxLength),rule:projectKeyExpression(policy.data),
          })}>
            <input dir="ltr" className="key-input" name="key" value={editIdentity ? key : project.key} readOnly={!editIdentity} pattern={projectKeyInputPattern} required
              data-extended={(policy.data?.projectKeyMaxLength ?? key.length) > 10 || undefined}
              maxLength={policy.data?.projectKeyMaxLength ?? maxProjectKeyLength} onChange={event => setKey(event.currentTarget.value.toUpperCase())} />
          </Field>
          <Field label={t('projects.description')}>
            <textarea
              name="description"
              rows={4}
              defaultValue={project.description}
              maxLength={4000}
              readOnly={!edit}
            />
          </Field>
          {edit ? (
            <UserSelect
              path={base + '/candidates'}
              name="leadId"
              label={t('projects.lead')}
              value={lead}
              onChange={setLead}
              initial={{
                id: project.leadId,
                name: project.leadName,
              }}
            />
          ) : (
            <Input
              label={t('projects.lead')}
              readOnly
              value={project.leadName}
            />
          )}
          <Input label={t('projects.siteUrl')} name="url" type="url" maxLength={2048} defaultValue={project.url ?? ''} readOnly={!edit} />
          <ProjectType value={type} onChange={setType} locked={!edit} />
          <Input label={t('projects.management')} value={t(`projects.management.${project.management ?? 'company'}`)} readOnly />
          {project.management === 'team' && <AccessMode value={access} onChange={setAccess} locked={!edit} />}
          <CategoryPicker selected={project.categoryId} selectedName={project.categoryName} disabled={!editIdentity} />
          <DefaultAssignee value={project.defaultAssignee} disabled={!edit} />
          <AvatarPicker projectKey={key} value={avatar} onChange={setAvatar} disabled={!edit || task.busy} onBusy={setAvatarBusy} />
          <Notice {...task} />
          {edit && (
            <div>
              <button className="btn primary" disabled={task.busy || avatarBusy}>
                {t('workspace.save')}
              </button>
            </div>
          )}
        </form>
      </section>
      {(archive || trash) && (
        <section className="panel archive-panel button-row">
          {archive && <button
            className="btn" type="button"
            onClick={() => {
              if (
                window.confirm(
                  t(
                    project.archived
                      ? 'projects.restoreConfirm'
                      : 'projects.archiveConfirm',
                  ),
                )
              )
                void task.run(
                  () => change({ archived: !project.archived }),
                  'workspace.saved',
                );
            }}
            disabled={task.busy}
          >
            <Icon name="archive" />
            {t(project.archived ? 'projects.unarchive' : 'projects.archive')}
          </button>}
          {trash && <button className="btn danger" type="button" disabled={task.busy} onClick={() => {
            if (!window.confirm(t('projects.trashConfirm',{name:project.name}))) return;
            void task.run(async () => {
              await command(base + (siteTrash ? '/trash' : '/trash/team'),'POST',{});
              refresh();
              void navigate(user?.actions?.includes('projects.trash.view') ? '/admin/projects/trash' : '/projects',{replace:true});
            });
          }}><Icon name="archive" />{t('projects.trashProject')}</button>}
        </section>
      )}
    </div>
  );
}
export function Members() {
  const { project, base } = useOutletContext<ProjectContext>();
  const { t } = useText();
  const [version, update] = useState(0);
  const [person, choose] = useState('');
  const [role, setRole] = useState<ProjectRole>('member');
  const [profile, showProfile] = useState<RosterMember>();
  const roster = useRef<HTMLTableElement>(null);
  const task = useTask();
  const result = usePages<RosterMember>(base + '/members', version);
  const manage = project.actions.includes('project.members.manage');
  const refresh = () => update((v) => v + 1);
  useProjectEvents(
    project.actions.includes('project.view') ? project.id : undefined,
    () => {},
    refresh,
  );
  async function upsert(id: string, nextRole: string) {
    await send<Member>(base + '/members', 'POST', memberSchema, {
      userId: id,
      role: nextRole,
    });
    update((v) => v + 1);
  }
  return (
    <>
      <h2 className="section-heading">{t('projects.members')}</h2>
      {manage && (
        <form
          className="panel member-add"
          onSubmit={(event) => {
            event.preventDefault();
            void task.run(async () => {
              await upsert(person, role);
              choose('');
            }, 'projects.memberAdded');
          }}
        >
          <UserSelect
            path={base + '/candidates'}
            label={t('projects.user')}
            name="userId"
            value={person}
            onChange={choose}
            version={version}
          />
          <Field label={t('projects.role')}>
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as ProjectRole)}
            >
              {roles.map((r) => (
                <option key={r} value={r}>
                  {t(`projects.role.${r}`)}
                </option>
              ))}
            </select>
          </Field>
          <button className="btn primary" disabled={task.busy}>
            <Icon name="plus" />
            {t('projects.addMember')}
          </button>
        </form>
      )}
      <Notice {...task} />
      <Notice error={result.error} />
      {!result.loaded && !result.error && <Loading />}
      {result.loaded && (
        <div className="table-panel">
          <table className="people-table" ref={roster}>
            <thead>
              <tr>
                <th>{t('projects.user')}</th>
                <th>{t('projects.role')}</th>
                {manage && (
                  <th>
                    <span className="sr-only">
                      {t('identity.accountActions')}
                    </span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {result.items.map((m) => (
                <tr key={m.userId}>
                  <td>
                    <div className="person">
                      <Avatar name={m.name} />
                      <div>
                        {!m.serviceAccount && project.actions.includes('project.view')
                          ? <button className="text-btn person-profile-trigger" type="button" data-person-id={m.userId}
                            onClick={() => showProfile(m)}>{m.name}</button>
                          : <strong>{m.name}</strong>}
                        {m.serviceAccount && <Badge variant="neutral" text={t('integrations.bot')} />}
                        {m.active === false && <Badge variant="neutral" text={t('workspace.inactive')} />}
                        {m.email && <small>{m.email}</small>}
                      </div>
                    </div>
                  </td>
                  <td>
                    {manage && m.active !== false && m.userId !== project.leadId ? (
                      <select
                        aria-label={t('workspace.chooseRoleFor', {
                          name: m.name,
                        })}
                        value={m.role}
                        disabled={task.busy}
                        onChange={(e) => {
                          const next = e.target.value;
                          void task.run(
                            () => upsert(m.userId, next),
                            'workspace.saved',
                          );
                        }}
                      >
                        {roles.map((r) => (
                          <option key={r} value={r}>
                            {t(`projects.role.${r}`)}
                          </option>
                        ))}
                      </select>
                    ) : (
                      t(`projects.role.${m.role}`)
                    )}
                  </td>
                  {manage && (
                    <td>
                      {m.userId !== project.leadId && (
                        <button
                          className="text-btn danger"
                          disabled={task.busy}
                          onClick={() => {
                            if (window.confirm(t('projects.removeConfirm')))
                              void task.run(async () => {
                                await command(
                                  base + '/members/' + m.userId,
                                  'DELETE',
                                );
                                update((v) => v + 1);
                              }, 'workspace.saved');
                          }}
                        >
                          {t('projects.remove')}
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {result.hasMore && (
        <button
          className="btn more"
          disabled={result.busy}
          onClick={result.more}
        >
          {t('workspace.more')}
        </button>
      )}
    {profile && <PersonProfile base={base} person={profile} roster={roster}
      activity={(project.readActions ?? project.actions).includes('issue.view')}
      close={() => showProfile(undefined)} />}
    </>
  );
}
