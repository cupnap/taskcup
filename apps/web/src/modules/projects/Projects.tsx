import {useState} from 'react';
import {
  createProjectSchema, projectKeyExpression, projectKeyInputPattern, projectTypeSchema,
  type Project, type ProjectKeyPolicy, type ProjectTemplate,
} from '@taskcup/shared';
import {Link, useNavigate, useSearchParams} from 'react-router-dom';
import {projectAccessLabel} from './access-label';
import {UserSelect} from './UserSelect';
import {command, send} from '../../client';
import {useSession} from '../../session';
import {useText} from '../../i18n';
import {Badge, EmptyState, Field, Input, Loading, Notice, ProjectMark, Title} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {AccessMode, AvatarPicker, CategoryPicker, DefaultAssignee, ProjectModel, ProjectType} from './project-configuration';
import {ProjectChoice, TemplatePicker} from './project-templates';
import {useDemoMode} from '../demo/Demo';
import './project-catalogue.css';

const filterKeys = ['q','type','categoryId','starred'] as const;

export function ProjectList({management = false}: {management?:boolean}) {
  const {t} = useText();
  const {projectVersion, user, refreshProjects} = useSession();
  const demo = useDemoMode();
  const create = !demo && user?.actions?.includes('project.create');
  const star = !demo && !management && user?.actions?.includes('projects.star');
  const [search, setSearch] = useSearchParams();
  const query = new URLSearchParams();
  for (const key of filterKeys) {
    const value = search.get(key);
    if (value && (key !== 'starred' || star) && (!demo || key !== 'categoryId')) query.set(key,value);
  }
  const path = management ? '/projects/settings' : '/projects';
  const result = usePages<Project>(path + (query.size ? '?' + query : ''), projectVersion);
  const task = useTask();
  return <>
    <Title title={t(management ? 'projects.manageProjects' : 'workspace.projects')}>
      {create && <Link className="btn primary" to="/projects/new"><Icon name="plus" />{t('projects.createProject')}</Link>}
    </Title>
    <form className="project-filters" key={query.toString()} onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const next = new URLSearchParams();
      for (const key of filterKeys) {
        const value = data.get(key);
        if (typeof value === 'string' && value.trim()) next.set(key,value.trim());
      }
      setSearch(next);
    }}>
      <Input label={t('projects.searchProjects')} name="q" type="search" maxLength={254}
        defaultValue={query.get('q') ?? ''} placeholder={t('projects.searchHint')} />
      <Field label={t('projects.type')}>
        <select name="type" defaultValue={query.get('type') ?? ''}>
          <option value="">{t('projects.allTypes')}</option>
          {projectTypeSchema.options.map(type => <option key={type} value={type}>{t(`projects.type.${type}`)}</option>)}
        </select>
      </Field>
      {!demo && <CategoryPicker filter selected={query.get('categoryId')} />}
      <div className="button-row project-filter-actions">
        {star && <label className="project-toggle"><input type="checkbox" name="starred" value="true" defaultChecked={query.get('starred') === 'true'} />{t('projects.onlyStarred')}</label>}
        <button className="btn" type="submit"><Icon name="search" />{t('projects.find')}</button>
        {!!query.size && <button type="button" className="text-btn" onClick={() => setSearch({})}>{t('projects.resetFilters')}</button>}
      </div>
    </form>
    <Notice error={task.error ?? result.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && (result.items.length ? <div className="table-panel">
      <table className="projects-table project-catalogue">
        <caption className="sr-only">{t('projects.projectList')}</caption>
        <thead><tr>
          <th scope="col">{t('projects.project')}</th>
          <th scope="col">{t('projects.key')}</th>
          <th scope="col">{t('projects.type')}</th>
          <th scope="col">{t('projects.category')}</th>
          <th scope="col">{t('projects.access')}</th>
          <th scope="col">{t('projects.status')}</th>
          {star && <th scope="col" className="project-star-column"><span className="sr-only">{t('projects.starredProjects')}</span></th>}
        </tr></thead>
        <tbody>{result.items.map(project => <tr key={project.id}>
          <td><Link className="project-cell" to={'/projects/' + project.id + (management ? '/settings' : '')}>
            <ProjectMark value={project.key} avatar={project.avatar} />
            <span><strong id={'project-name-' + project.id}>{project.name}</strong>{project.description && <small>{project.description}</small>}</span>
          </Link></td>
          <td><code>{project.key}</code></td>
          <td>{t(`projects.type.${project.type ?? 'software'}`)}</td>
          <td>{project.categoryName ?? <span className="muted">{t('projects.noCategory')}</span>}</td>
          <td>{t(projectAccessLabel(project))}</td>
          <td><Badge variant={project.archived ? 'neutral' : 'live'} text={t(project.archived ? 'projects.archived' : 'projects.activeProject')} /></td>
          {star && <td><button className="icon-btn project-star" type="button" aria-pressed={!!project.starred}
            aria-label={t(project.starred ? 'projects.unstar' : 'projects.star')}
            aria-describedby={'project-name-' + project.id}
            title={t(project.starred ? 'projects.unstar' : 'projects.star')}
            disabled={task.busy || project.archived} onClick={() => void task.run(async () => {
              await command('/projects/' + project.id + '/star',project.starred ? 'DELETE' : 'PUT');
              refreshProjects();
            })}><Icon name="star" /></button></td>}
        </tr>)}</tbody>
      </table>
    </div> : <EmptyState icon="folder" title={t(query.size ? 'projects.noMatches' : 'projects.noProjects')}
      hint={t(query.size ? 'projects.noMatchesHelp' : create ? 'projects.noProjectsHelp' : 'projects.noMembershipHelp')} />)}
    {result.hasMore && <button className="btn more" onClick={result.more} disabled={result.busy}>{t('workspace.more')}</button>}
  </>;
}

export function ProjectCreate() {
  const { t } = useText();
  const { user, refreshProjects } = useSession();
  const [key, setKey] = useState('');
  const [lead, setLead] = useState(user?.id ?? '');
  const [type, setType] = useState<NonNullable<Project['type']>>('software');
  const [management, setManagement] = useState<NonNullable<Project['management']>>('company');
  const [access, setAccess] = useState<NonNullable<Project['accessMode']>>('private');
  const [template, setTemplate] = useState<ProjectTemplate>();
  const [share, setShare] = useState(false);
  const [source, setSource] = useState('');
  const [avatar, setAvatar] = useState<string | null>(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const task = useTask();
  const nav = useNavigate();
  const canCreate = user?.actions?.includes('project.create');
  const policy = useResource<ProjectKeyPolicy>(canCreate ? '/projects/key-policy' : null);
  if (!canCreate) return <Notice error="FORBIDDEN" />;
  if (!policy.data) return <>
    <Title title={t('projects.createProject')} />
    {policy.error
      ? <><Notice error={policy.error} /><button type="button" className="btn" onClick={policy.refresh}>{t('workspace.retry')}</button></>
      : <Loading />}
  </>;
  return <>
    <Title title={t('projects.createProject')} />
    <form className="panel form-column stack" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const data = {
        key, name:values.get('name'), leadId:lead || undefined, description:values.get('description'), type:share ? undefined : type, management,
        accessMode:management === 'team' ? access : undefined, avatar:avatar ?? undefined,
        templateId:share ? undefined : template?.id, shareConfigurationFrom:share ? source : undefined,
        categoryId:values.get('categoryId') || undefined, defaultAssignee:values.get('defaultAssignee') || undefined,
      };
      void task.run(async () => {
        const project = await send<Project>('/projects','POST',createProjectSchema,data);
        refreshProjects();
        void nav('/projects/' + project.id);
      });
    }}>
      <ProjectModel value={management} onChange={model => {
        setManagement(model);
        if (template?.management && model !== template.management) setTemplate(undefined);
        if (model !== 'company') setShare(false);
      }} locked={share} />
      {management === 'company' && <label className="project-toggle">
        <input type="checkbox" checked={share} onChange={event => {
          setShare(event.currentTarget.checked);
          if (event.currentTarget.checked) setTemplate(undefined);
        }} />{t('projects.shareConfiguration')}
      </label>}
      {share ? <ProjectChoice value={source} onChange={setSource} companyOnly hint="projects.shareConfigurationHelp" /> :
        <TemplatePicker management={management} selected={template} onChange={option => {
          setTemplate(option);
          if (option) setType(option.type);
        }} />}
      {!share && <ProjectType value={type} onChange={setType} locked={!!template} />}
      {management === 'team' && <AccessMode value={access} onChange={setAccess} />}
      <Input name="name" label={t('projects.projectName')} maxLength={120} required />
      <Field label={t('projects.key')} hintText={t('projects.keyHelp', {
        max:String(policy.data.projectKeyMaxLength), rule:projectKeyExpression(policy.data),
      })}>
        <input dir="ltr" name="key" className="key-input" value={key} data-extended={policy.data.projectKeyMaxLength > 10 || undefined}
          onChange={event => setKey(event.target.value.toUpperCase())}
          maxLength={policy.data.projectKeyMaxLength} pattern={projectKeyInputPattern} required />
      </Field>
      <Field label={t('projects.description')}>
        <textarea name="description" rows={3} maxLength={4000} />
      </Field>
      {user?.actions?.includes('projects.identity.manage') && <CategoryPicker />}
      <UserSelect path="/projects/candidates" label={t('projects.lead')} name="leadId" value={lead} onChange={setLead} initial={user ?? undefined} />
      {!share && (!template || template.builtIn) && <DefaultAssignee />}
      <AvatarPicker projectKey={key} value={avatar} onChange={setAvatar} disabled={task.busy} onBusy={setAvatarBusy} />
      <Notice {...task} />
      <div className="button-row">
        <button className="btn primary" disabled={task.busy || avatarBusy || (share && !source)}>{t('projects.createProject')}</button>
        <Link className="btn" to="/projects">{t('workspace.cancel')}</Link>
      </div>
    </form>
  </>;
}
