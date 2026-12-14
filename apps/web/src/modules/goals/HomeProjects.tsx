import {useState} from 'react';
import {
  goalIdSchema, homeProjectCreateSchema, homeProjectPatchSchema, type GoalUpdate, type HomeProject,
} from '@taskcup/shared';
import {Link, useNavigate, useParams} from 'react-router-dom';
import {send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Badge, EmptyState, Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {issueFormText, projectPath, useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {goalOptionsPath, goalPath, homeProjectDirectoryPath, homeProjectEndpoint, homeProjectPage} from './paths';
import {DeleteUpdate, FollowButton, GoalStatus, StatusEditor, StatusFeed, UpdateNavigation} from './Updates';

type Choice = {id: string; name: string};
type Grant = NonNullable<HomeProject['access']>[number];
type Summary = Pick<HomeProject,'id'|'name'|'status'|'archived'|'following'|'restricted'>;

function Choose({endpoint,labelKey,picked,add}: {endpoint: string; labelKey: MessageKey; picked?: readonly Choice[]; add: (item: Choice) => void}) {
  const {t} = useText();
  const [query, setQuery] = useState('');
  const q = useDelayed(query.trim());
  const options = usePages<Choice>(endpoint + '?' + new URLSearchParams({q}));
  return <div className="goals-form">
    <Input type="search" label={t(labelKey)} value={query} maxLength={120} onChange={event => setQuery(event.currentTarget.value)}
      onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}} />
    <Field label={t('goals.chooseResult')}>
      <select value="" onChange={event => {
        const item = options.items.find(item => item.id === event.currentTarget.value);
        if (item) add(item);
      }}>
        <option value="">{t(options.loaded && !options.items.length ? 'goals.noChoices' : 'goals.chooseResult')}</option>
        {options.items.filter(item => !picked?.some(value => value.id === item.id)).map(item =>
          <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </Field>
    <Notice error={options.error} />
    {options.hasMore && <More busy={options.busy} more={options.more} />}
  </div>;
}

function LinksField({picked, update, endpoint, labelKey}: {picked: Choice[]; update: (items: Choice[]) => void; endpoint: string; labelKey: MessageKey}) {
  const {t} = useText();
  return <div className="goals-form">
    {picked.length > 0 && <ul className="goals-list panel">
      {picked.map(item => <li key={item.id}>{item.name}
        <button type="button" className="text-btn" onClick={() => update(picked.filter(link => link.id !== item.id))}
          aria-label={t('goals.unselect',{name:item.name})}>{t('goals.removeLink')}</button>
      </li>)}
    </ul>}
    <Choose endpoint={endpoint} picked={picked} labelKey={labelKey} add={item => update([...picked,item])} />
  </div>;
}

function ProjectEditor({project, close, saved}: {project?: HomeProject; close: () => void; saved: (id: string, removed?: boolean) => void}) {
  const {t} = useText();
  const {user} = useSession();
  const task = useTask();
  const [owner, setOwner] = useState<Choice | undefined>(project ? {id:project.ownerId,name:project.ownerName ?? t('goals.ownerCurrent')}
    : user ? {id:user.id,name:user.name} : undefined);
  const [projects, setProjects] = useState<Choice[]>(project?.projects ?? []);
  const [goals, setGoals] = useState<Choice[]>(project?.goals ?? []);
  const [grants, setGrants] = useState<Grant[]>(project?.access ?? []);
  const title = t(project ? 'goals.editHomeProject' : 'goals.createHomeProject');
  return <Dialog title={title} close={close} busy={task.busy}>
    <form className="goals-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const fields = new FormData(event.currentTarget);
      const input = {
        name: issueFormText(fields,'name'), description: issueFormText(fields,'description'), ownerId: owner?.id,
        restricted: fields.has('restricted'), projectIds: projects.map(item => item.id), goalIds: goals.map(item => item.id),
        access: grants.map(({userId,level}) => ({userId,level})),
      };
      void task.run(async () => {
        if (project) {
          const result = await send<{id: string; accessRemoved?: boolean}>(homeProjectEndpoint + '/' + project.id,
            'PATCH',homeProjectPatchSchema,{...input,version:project.version});
          saved(result.id,result.accessRemoved);
        } else {
          const result = await send<HomeProject>(homeProjectEndpoint,'POST',homeProjectCreateSchema,input);
          saved(result.id);
        }
      });
    }}>
      <Input label={t('goals.name')} name="name" defaultValue={project?.name} maxLength={120} required data-initial-focus />
      <Field label={t('goals.description')}>
        <textarea name="description" rows={3} maxLength={10000} defaultValue={project?.description} />
      </Field>
      <label className="goals-controls">
        <input type="checkbox" name="restricted" defaultChecked={project?.restricted} />
        <span>{t('goals.restrictedHomeProject')}</span>
      </label>
      <details>
        <summary>{t('goals.owner')}</summary>
        {owner && <p className="muted">{owner.name}</p>}
        <Choose endpoint="/teams/people" labelKey="goals.findOwner" add={setOwner} />
      </details>
      <details>
        <summary>{t('goals.linkedProjects')}</summary>
        <LinksField picked={projects} update={setProjects} endpoint={homeProjectEndpoint + '/project-options'} labelKey="goals.searchProjects" />
      </details>
      <details>
        <summary>{t('goals.linkedGoals')}</summary>
        <LinksField picked={goals} update={setGoals} endpoint={goalOptionsPath} labelKey="goals.search" />
      </details>
      <details>
        <summary>{t('goals.shareHomeProject')}</summary>
        {grants.length > 0 && <ul className="goals-list panel">
          {grants.map(grant => <li key={grant.userId}>
            <strong>{grant.name}</strong>
            <select aria-label={t('goals.accessFor',{name:grant.name})} value={grant.level} onChange={event => {
              const level = event.currentTarget.value === 'edit' ? 'edit' : 'view';
              setGrants(grants.map(item => item.userId === grant.userId ? {...item,level} : item));
            }}>
              <option value="view">{t('goals.readAccess')}</option><option value="edit">{t('goals.writeAccess')}</option>
            </select>
            <button type="button" className="text-btn" onClick={() => setGrants(grants.filter(item => item.userId !== grant.userId))}
              aria-label={t('goals.unselect',{name:grant.name})}>{t('goals.removeLink')}</button>
          </li>)}
        </ul>}
        <Choose endpoint="/teams/people" labelKey="goals.findPerson" picked={grants.map(({userId,name}) => ({id:userId,name}))}
          add={person => setGrants([...grants,{userId:person.id,name:person.name,level:'view'}])} />
      </details>
      <Notice error={task.error} />
      <div className="goals-controls">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{project ? t('issues.save') : title}</button>
      </div>
    </form>
  </Dialog>;
}

export function HomeProjectDirectory() {
  const {t} = useText();
  const {user} = useSession();
  const navigate = useNavigate();
  const [search,setSearch] = useState('');
  const [creating,setCreating] = useState(false);
  const q = useDelayed(search.trim());
  const result = usePages<Summary>(homeProjectEndpoint + '?' + new URLSearchParams({q}));
  return <section className="goals-workspace">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="goals.homeProjects" /></HeaderContextSlot>
    <Title title={t('goals.updates')}>
      {user?.actions?.includes('goals.home.write') && <button type="button" className="btn primary" onClick={() => setCreating(true)}>
        <Icon name="plus" />{t('goals.createHomeProject')}
      </button>}
    </Title>
    <UpdateNavigation />
    <Input type="search" label={t('goals.searchProjects')} value={search} maxLength={120} onChange={event => setSearch(event.currentTarget.value)} />
    <Notice error={result.error} />
    {!result.loaded && !result.error && <Loading />}
    {result.loaded && !result.items.length && <EmptyState icon="folder" title={t('goals.noProjects')}
      hint={t(q ? 'goals.changeSearch' : user?.actions?.includes('goals.home.write') ? 'goals.emptyHomeProjects' : 'goals.noProjectsHint')} />}
    {result.items.length > 0 && <ul className="goals-list panel">
      {result.items.map(project => <li key={project.id}>
        <Link to={homeProjectPage(project.id)}>{project.name}</Link>
        <div className="goals-update-meta">
          {project.archived ? <Badge text={t('goals.archived')} variant="neutral" /> : <GoalStatus status={project.status} />}
          {project.following && <span>{t('goals.following')}</span>}
        </div>
      </li>)}
    </ul>}
    {result.hasMore && <More busy={result.busy} more={result.more} />}
    {creating && <ProjectEditor close={() => setCreating(false)} saved={id => {setCreating(false);void navigate(homeProjectPage(id));}} />}
  </section>;
}

function HomeProjectContent({id}: {id: string}) {
  const {t} = useText();
  const {user} = useSession();
  const navigate = useNavigate();
  const [editDetails,setDetails] = useState(false);
  const [revision,revise] = useState(0);
  const [editing,setEditing] = useState<{entry?: GoalUpdate}>();
  const [deleting,setDeleting] = useState<GoalUpdate>();
  const resource = useResource<HomeProject>(homeProjectEndpoint + '/' + id);
  const path = homeProjectEndpoint + '/' + id + '/updates';
  const stream = usePages<GoalUpdate>(resource.data ? path : null,revision);
  const archive = useTask();
  const refresh = () => {resource.refresh();revise(value => value+1);};
  if (resource.error) return <Notice error={resource.error} />;
  const project = resource.data;
  if (!project) return <Loading />;
  const canEdit = project.canEdit && user?.actions?.includes('goals.home.write');
  return <div className="goals-workspace">
    <HeaderContextSlot><WorkspaceBreadcrumbs section="goals.homeProjects" /></HeaderContextSlot>
    <Link to={homeProjectDirectoryPath}>{t('goals.homeProjects')}</Link>
    <div className="panel goals-summary home-project-summary">
      <Title title={project.name}>
        <FollowButton path={homeProjectEndpoint + '/' + id} enabled={!!user?.actions?.includes('goals.home.follow')} />
        {canEdit && <button type="button" className="btn" onClick={() => setDetails(true)}>{t('goals.editHomeProject')}</button>}
        {canEdit && <button type="button" className="btn" disabled={archive.busy} onClick={() => void archive.run(async () => {
          await send(homeProjectEndpoint + '/' + id,'PATCH',homeProjectPatchSchema,{version:project.version,archived:!project.archived});
          refresh();
        })}>{t(project.archived ? 'goals.restoreHomeProject' : 'goals.archiveHomeProject')}</button>}
      </Title>
      <div className="goals-update-meta">
        <GoalStatus status={project.status} />
        {project.archived && <Badge text={t('goals.archived')} variant="neutral" />}
        {project.restricted && <span>{t('goals.restrictedHomeProject')}</span>}
        {project.ownerName && <span>{t('goals.ownerValue',{name:project.ownerName})}</span>}
      </div>
      <Notice error={archive.error} />
      {project.description && <p className="goals-prose">{project.description}</p>}
    </div>
    <div className="goals-columns">
      <section className="goals-section">
        <header className="goals-heading">
          <h2>{t('goals.projectUpdates')}</h2>
          {canEdit && !project.archived && <button type="button" className="btn primary" onClick={() => setEditing({})}>
            <Icon name="plus" />{t('goals.publish')}
          </button>}
        </header>
        <StatusFeed result={stream} path={path} revision={revision} edit={entry => canEdit && !project.archived && <div className="goals-controls">
          <button type="button" className="text-btn" onClick={() => setEditing({entry})}>{t('goals.editUpdate')}</button>
          <button type="button" className="text-btn" onClick={() => setDeleting(entry)}>{t('goals.deleteUpdate')}</button>
        </div>} />
      </section>
      <aside className="goals-section">
        <h2>{t('goals.linkedProjects')}</h2>
        {project.projects.length > 0 ? <ul className="goals-list panel">{project.projects.map(link => <li key={link.id}>
          <Link to={projectPath(link.id)}>{link.name}</Link>
        </li>)}</ul> : <p className="muted">{t(canEdit ? 'goals.addLinkedProject' : 'goals.noLinkedProjects')}</p>}
        <h2>{t('goals.linkedGoals')}</h2>
        {project.goals.length > 0 ? <ul className="goals-list panel">{project.goals.map(link => <li key={link.id}>
          <Link to={goalPath(link.projectId,link.id)}>{link.name}</Link>
        </li>)}</ul> : <p className="muted">{t(canEdit ? 'goals.addLinkedGoal' : 'goals.noLinkedGoals')}</p>}
      </aside>
    </div>
    {editDetails && <ProjectEditor project={project} close={() => setDetails(false)} saved={(_id,removed) => {
      setDetails(false);
      if (removed) void navigate(homeProjectDirectoryPath);
      else refresh();
    }} />}
    {editing && <StatusEditor path={path} status={project.status === 'pending' ? undefined : project.status} entry={editing.entry}
      close={() => setEditing(undefined)} saved={() => {setEditing(undefined);refresh();}} />}
    {deleting && <DeleteUpdate path={path} entry={deleting} close={() => setDeleting(undefined)}
      deleted={() => {setDeleting(undefined);refresh();}} />}
  </div>;
}

export function HomeProjectPage() {
  const id = goalIdSchema.safeParse(useParams().homeProjectId);
  return id.success ? <HomeProjectContent key={id.data} id={id.data} /> : <Notice error="NOT_FOUND" />;
}
