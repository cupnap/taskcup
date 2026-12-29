import {useEffect, useRef, useState} from 'react';
import {Link, useNavigate, useOutletContext, useParams, useSearchParams} from 'react-router-dom';
import type {Board, BoardSummary, Project} from '@taskcup/shared';
import type {WebFeature} from '../../feature';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Loading, Notice, Title} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {useAgileNavigation} from './agile-navigation';
import {useCanBulk} from '../bulk/Selection';
import {projectPath} from '../issues/api';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {VisitedStar} from '../views/NavigationStar';
import {boardEventEffect, isBoardFilterCommentEvent, useBoardProjectEvents} from './board-events';
import {boardPath, projectBoardsPath, useBoardOverview, useBoardPages, useBoardResource, useBoardSprints, type BoardProject} from './api';
import {projectFeatureEnabled} from '../projects/project-configuration';
import {useDemoMode} from '../demo/Demo';
import {Backlog} from './Backlog';
import {BoardCreateDialog, BoardDirectory, workspaceBoardPath} from './BoardDirectory';
import {BoardSettings} from './BoardSettings';
import {BoardSystemSettings} from './BoardSystemSettings';
import {BoardView} from './BoardView';
import './agile.css';
import './composition.css';

type ProjectContext = {project: Project; base: string};

function ProjectBoards({backlog = false}: {backlog?: boolean}) {
  const {project, base} = useOutletContext<ProjectContext>();
  const [revision, refresh] = useState(0);
  const [search] = useSearchParams();
  const boards = useBoardPages<BoardSummary>(projectBoardsPath(project.id), revision);
  return <BoardSurface project={project} route={base + '/boards'} revision={revision} backlog={backlog}
    refreshDirectory={() => refresh(value => value + 1)} boards={boards} boardId={search.get('board') ?? boards.items[0]?.id} />;
}

function WorkspaceBoard() {
  const {board: boardId} = useParams();
  return (
    <>
      <HeaderContextSlot><WorkspaceBreadcrumbs section="boards.tab" /></HeaderContextSlot>
      <BoardSurface boardId={boardId} route={workspaceBoardPath(boardId ?? '')} />
    </>
  );
}

function WorkspaceBoardTitle({name, board, project}: {name:string; board?:Board; project?:Project}) {
  const {t} = useText();
  const demo = useDemoMode();
  return <Title title={name}>
    {board && <VisitedStar kind="board" id={board.id} />}
    {demo && project && <Link className="btn" to={projectPath(project.id)}>
      <Icon name="folder" />{project.name}
    </Link>}
    <Link to="/boards" className="btn">{t('boards.composition.allBoards')}</Link>
  </Title>;
}

function BoardSurface({project, route, boardId, boards, revision = 0, refreshDirectory, backlog = false}: {
  project?: Project; route: string; boardId?: string; revision?: number;
  boards?: ReturnType<typeof useBoardPages<BoardSummary>>; refreshDirectory?: () => void; backlog?: boolean;
}) {
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const {t} = useText();
  const {user} = useSession();
  const [creating, setCreating] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [lazySettings, updateSettings] = useState(0);
  const [localRevision, setRevision] = useState(0);
  const [overviewRevision, setOverviewRevision] = useState(0);
  const [sprintRevision, setSprintRevision] = useState(0);
  const refresh = () => setRevision(value => value + 1);
  const refreshSettings = () => {
    updateSettings(value => value + 1);
    refreshDirectory?.();
  };
  const version = localRevision + lazySettings + revision;
  const config = useBoardResource<Board>(boardId ? boardPath(boardId) : null, version);
  const location = config.data?.location;
  const belongs = !project || (location ? location.kind === 'project' && location.id === project.id : config.data?.projectId === project.id);
  const board = belongs ? config.data : undefined;
  const contextId = board?.projectId ?? project?.id ?? board?.statuses.find(({projectId}) => !!projectId)?.projectId;
  const anchor = useBoardResource<Project>(contextId && contextId !== project?.id ? '/projects/' + contextId : null, version);
  const context: BoardProject = (contextId === project?.id ? project : anchor.data) ?? {id:contextId ?? '', actions:[]};
  const canBulk = useCanBulk() && !context.archived;
  const working = board?.filterMissing ? undefined : board;
  const backlogEnabled = projectFeatureEnabled(context,'backlog');
  const view = (backlog || search.get('view') === 'backlog') && backlogEnabled ? 'backlog' : 'board';
  const hasBacklog = backlogEnabled && (working?.kind === 'scrum' || working?.columns.some(({backlog}) => backlog));
  const active = useBoardSprints(working?.kind === 'scrum' && view === 'board' ? working.id : undefined, sprintRevision + version, 'active');
  const sprintPicker = view === 'board' && projectFeatureEnabled(context,'sprints') && (active.items.length > 1 || active.hasMore);
  const wantedSprint = search.get('sprint');
  const activeSprint = active.items.find(({id}) => id === wantedSprint) ?? active.items[0];
  const overview = useBoardOverview(working?.id, {sprintId:view === 'board' ? activeSprint?.id : undefined}, overviewRevision + version);

  // Preserve a selected Sprint beyond the first keyset page.
  useEffect(() => {
    if (view !== 'board' || !wantedSprint || active.items.some(({id}) => id === wantedSprint) || active.busy) return;
    if (active.hasMore) active.more();
    else if (active.loaded) setSearch(values => {
      const next = new URLSearchParams(values);
      next.delete('sprint');
      return next;
    }, {replace:true});
  }, [view, wantedSprint, active.items, active.hasMore, active.busy, active.loaded, active.more, setSearch]);

  const changeQueued = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => {
    clearTimeout(changeQueued.current);
    changeQueued.current = undefined;
  }, [contextId, boardId, view]);
  function refreshOverview() {
    if (changeQueued.current) return;
    changeQueued.current = setTimeout(() => {
      changeQueued.current = undefined;
      if (view === 'backlog') refresh();
      else setOverviewRevision(value => value + 1);
    }, 45);
  }
  useBoardProjectEvents(contextId, board, (event) => {
    const effect = boardEventEffect(event, boardId, board?.kind === 'scrum');
    if (effect === 'settings') refreshSettings();
    else if (effect === 'reload') refresh();
    else if (effect === 'sprint') {
      setSprintRevision(value => value + 1);
      refreshOverview();
    } else if (effect === 'overview' || (view === 'board' && (board?.filterId || search.has('quickFilterId')) &&
      (isBoardFilterCommentEvent(event) || event.type === 'issue.watch.changed' || event.type.startsWith('issue-extras.'))))
      refreshOverview();
  }, () => {
    refreshSettings();
    refresh();
  });

  function link(nextView: 'board' | 'backlog') {
    const next = new URLSearchParams(search);
    next.delete('selectedIssue');
    if (project && boardId) next.set('board', boardId);
    if (nextView === 'backlog') next.set('view', nextView);
    else next.delete('view');
    return route + (next.size ? '?' + next : '');
  }
  function choose(id: string, nextView: 'board' | 'backlog' = view) {
    setSearch({board:id, ...(nextView === 'backlog' ? {view:nextView} : {})});
  }
  const reports = working && context.actions.includes('report.view') ? projectPath(context.id) + '/reports?' + new URLSearchParams({
    board: working.id, ...(working.kind === 'kanban' ? {kind: 'flow'} : activeSprint ? {kind: 'sprint', sprint: activeSprint.id} : {}),
  }) : undefined;
  useAgileNavigation(working && hasBacklog ? link('backlog') : undefined, working ? link('board') : undefined, reports);
  const demo = useDemoMode();
  const canCreate = !demo && !!project && !project.archived && !!(user?.actions?.includes('board.configure') || project.actions.includes('board.manage'));
  const name = board?.name ?? boards?.items.find(({id}) => id === boardId)?.name;
  return (
    <section className="agile-page">
      {!project && name && <WorkspaceBoardTitle name={name} board={working} project={anchor.data ?? undefined} />}
      {(project || hasBacklog) && <header className="agile-header">
        {boards && <div className="agile-board-picker">
          <Icon name="layers" />
          <select aria-label={t('boards.chooseBoard')} value={boardId ?? ''} disabled={!boards.items.length && !name}
            onChange={event => choose(event.target.value)}>
            {!boardId && <option value="">{t('boards.tab')}</option>}
            {boardId && !boards.items.some(({id}) => id === boardId) && <option value={boardId}>{name ?? t('boards.board')}</option>}
            {boards.items.map(({id, name: label}) => <option key={id} value={id}>{label}</option>)}
          </select>
          {boards.hasMore && <button className="btn" type="button" disabled={boards.busy} onClick={boards.more}>{t('workspace.more')}</button>}
        </div>}
        {working && !backlog && (
          <nav className="agile-view-toggle" aria-label={t('boards.tab')}>
            <Link aria-current={view === 'board' ? 'page' : undefined} to={link('board')}>{t('boards.board')}</Link>
            {hasBacklog && <Link aria-current={view === 'backlog' ? 'page' : undefined} to={link('backlog')}>{t('boards.backlog.title')}</Link>}
          </nav>
        )}
        {project && working && <VisitedStar kind="board" id={working.id} />}
        {sprintPicker && (
          <div className="board-active-picker">
            <Field label={t('boards.composition.activeSprint')}>
              <select value={activeSprint?.id ?? ''} onChange={(event) => setSearch(values => {
                const next = new URLSearchParams(values);
                next.set('sprint', event.target.value); return next;
              })}>
                {active.items.map(({id,name: title}) => <option key={id} value={id}>{title}</option>)}
              </select>
            </Field>
            {active.hasMore && <button className="btn" type="button" disabled={active.busy} onClick={active.more}>{t('workspace.more')}</button>}
          </div>
        )}
        {working && activeSprint && view === 'board' && projectFeatureEnabled(context,'reports') && projectFeatureEnabled(context,'sprints') && context.actions.includes('report.view') &&
          <Link className="btn" to={projectPath(context.id) + '/reports?' + new URLSearchParams({kind:'sprint', board:working.id, sprint:activeSprint.id})}>
            {t('boards.composition.sprintReport')}
          </Link>}
        {canCreate && <button type="button" className="btn agile-create" onClick={() => setCreating(true)}>
          <Icon name="plus" />{t('boards.createBoard')}
        </button>}
      </header>}
      <Notice error={boards?.error ?? config.error ?? overview.error ?? active.error ?? (config.data && !board ? 'NOT_FOUND' : undefined)} />
      {!board && !config.error && !config.data && (boardId || boards && !boards.loaded) && !boards?.error && <Loading />}
      {boards?.loaded && !boardId && <p className="muted">{t('boards.noBoards')}</p>}
      {board?.filterMissing && <section className="panel board-missing-filter">
        <h2>{t('boards.composition.missingFilter')}</h2>
        <p>{t('boards.composition.replaceFilterHelp')}</p>
        <button type="button" className="btn primary" onClick={() => setRepairing(true)}>{t('boards.settings')}</button>
      </section>}
      {working && (
        view === 'backlog'
          ? <Backlog key={working.id} board={working} overview={overview.data} project={context} canBulk={canBulk} readOnly={demo} revision={version + sprintRevision} refresh={refresh} />
          : <BoardView key={working.id} board={working} overview={overview.data} project={context} canBulk={canBulk} revision={version}
              refresh={refresh} overviewRevision={overviewRevision} refreshOverview={refreshOverview} activeSprint={activeSprint} sprintPicker={sprintPicker} backlogHref={hasBacklog ? link('backlog') : undefined}
              saved={(updated) => {
                if (project && (updated.location?.kind !== 'project' || updated.location.id !== project.id))
                  void navigate(workspaceBoardPath(updated.id));
              }}
              deleted={() => {
                if (project) {
                  setSearch({});
                  refreshSettings();
                } else void navigate('/boards');
              }} />
      )}
      {repairing && board?.filterMissing && <BoardSettings board={board} close={() => setRepairing(false)} refresh={refreshSettings}
        deleted={() => {if (project) setSearch({}); else void navigate('/boards');}} />}
      {creating && canCreate && <BoardCreateDialog project={project} close={() => setCreating(false)} created={created => {
        if (created.location?.kind === 'project' && created.location.id === project?.id) {
          choose(created.id, 'board');
          refreshSettings();
        } else void navigate(workspaceBoardPath(created.id));
      }} />}
    </section>
  );
}

function ProjectBoardSettings() {
  const {project} = useOutletContext<ProjectContext>();
  const [boardId, choose] = useState<string>();
  const [revision, setRevision] = useState(0);
  const board = useBoardResource<Board>(boardId ? boardPath(boardId) : null, revision);
  const refresh = () => setRevision(value => value + 1);
  useBoardProjectEvents(project.id, board.data, (event) => {
    if (boardEventEffect(event, boardId) === 'settings') refresh();
  });
  return <>
    <BoardDirectory project={project} configure={project.archived ? undefined : choose} revision={revision} />
    {boardId && <Notice error={board.error ?? (board.data && !board.data.canManage ? 'FORBIDDEN' : undefined)} />}
    {boardId && board.data?.canManage && <BoardSettings board={board.data} close={() => choose(undefined)} refresh={refresh} />}
  </>;
}

export default {
  pages:[
    {path:'boards', element:<BoardDirectory />},
    {path:'boards/:board', element:<WorkspaceBoard />},
    {path:'admin/boards/settings', element:<BoardSystemSettings />},
  ],
  navigation:[
    {to:'/boards', label:'boards.tab', icon:'board', order:17},
    {to:'/admin/boards/settings', label:'boards.composition.systemSettings', permission:'board.configureSystem', group:'projects', icon:'calendar', order:31},
  ],
  projectPages:[
    {path:'boards', element:<ProjectBoards />, label:'boards.tab', permission:'board.view', primary:true, order:20, icon:'board'},
    {path:'backlog', element:<ProjectBoards backlog />, label:'boards.backlog.title', permission:'board.view', primary:true, order:22, icon:'ranking'},
    {path:'settings/boards', element:<ProjectBoardSettings />, label:'boards.composition.projectSettings', permission:'board.manage',
      order:35, icon:'board', settingsNavigation:true},
  ],
} satisfies WebFeature;
