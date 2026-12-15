import {useState, type FormEvent} from 'react';
import {Link, useNavigate, useSearchParams} from 'react-router-dom';
import {boardKindSchema, type Board, type BoardKind, type BoardLocation, type BoardSummary, type Project} from '@taskcup/shared';
import {useDemoMode} from '../demo/Demo';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {issueFormText} from '../issues/api';
import {IssueDialog, More} from '../issues/common';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {BoardFilterField, BoardLocationField} from './BoardComposition';
import {createBoard, createLocatedBoard, projectBoardsPath, useBoardPages} from './api';

export const workspaceBoardPath = (id: string) => '/boards/' + encodeURIComponent(id);

export function BoardCreateDialog({project, close, created}: {
  project?: Project; close: () => void; created: (board: Board) => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const projects = usePages<Project>(project ? null : '/projects');
  const [projectId, setProjectId] = useState(project?.id ?? '');
  const [selectedLocation, setLocation] = useState<BoardLocation>();
  const [kind, setKind] = useState<BoardKind>('scrum');
  const [filterId, setFilterId] = useState('');
  const task = useTask();
  const current = project ?? projects.items.find(({id}) => id === projectId);
  const location = selectedLocation ?? {kind:'project', id:projectId};
  const manageProject = current?.actions?.includes('board.manage') ?? false;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!current || task.busy || !manageProject && (!filterId || kind === 'business')) return;
    const form = new FormData(event.currentTarget);
    const input = {name:issueFormText(form, 'name'), kind, filterId:kind === 'business' ? null : filterId || null, location};
    void task.run(async () => {
      const board = await (project && manageProject ? createBoard(current.id, input) : createLocatedBoard(current.id, input));
      created(board);
      close();
    });
  }

  return (
    <IssueDialog title={t('boards.createBoard')} close={() => {if (!task.busy) close();}}>
      <form className="stack board-create-form" onSubmit={submit}>
        <Input label={t('boards.settingsName')} required name="name" maxLength={120} data-initial-focus />
        <div className="board-composition-grid">
          <Field label={t('boards.boardType')}>
            <select value={kind} onChange={(event) => setKind(boardKindSchema.parse(event.target.value))}>
              <option value="scrum">{t('boards.viewScrum')}</option>
              <option value="kanban">{t('boards.viewKanban')}</option>
              <option value="business">{t('boards.viewBusiness')}</option>
            </select>
          </Field>
          {!project && <div className="board-field-picker">
            <Field label={t('boards.composition.baseProject')}>
              <select value={projectId} required onChange={(event) => {
                setProjectId(event.target.value);
                setLocation(undefined);
              }}>
                <option value="">{t('boards.composition.chooseProject')}</option>
                {projects.items.map(({id, name, key, archived}) => <option value={id} key={id} disabled={archived}>
                  {t('boards.composition.projectOption', {name,key})}
                </option>)}
              </select>
            </Field>
            {projects.hasMore && <More busy={projects.busy} more={projects.more} />}
            <Notice error={projects.error} />
          </div>}
        </div>
        {kind !== 'business' && <BoardFilterField value={filterId} change={setFilterId} required={!!current && !manageProject} />}
        {current && user && <BoardLocationField value={location} change={setLocation} ownId={user.id} projectId={current.id} />}
        <Notice error={task.error} />
        <div className="issue-actions">
          <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
          <button className="btn primary" disabled={task.busy || !current || !manageProject && (!filterId || kind === 'business')}>{t('boards.createBoard')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

function DirectoryRows({items, projects, configure}: {
  items: BoardSummary[]; projects: Project[]; configure?: (id: string) => void;
}) {
  const {t} = useText();
  const names = new Map(projects.map(({id, name}) => [id, name]));
  return <ul className="board-directory-list">
    {items.map(board => {
      const kind = t(board.kind === 'scrum' ? 'boards.viewScrum' : board.kind === 'business' ? 'boards.viewBusiness' : 'boards.viewKanban');
      const place = board.location?.kind === 'project' ? names.get(board.location.id) ?? t('projects.project')
        : board.location?.kind === 'user' ? t('boards.composition.personal') : undefined;
      return <li key={board.id}>
        <span className="board-directory-icon"><Icon name="board" /></span>
        <div className="board-directory-row">
          <Link to={workspaceBoardPath(board.id)}>{board.name}</Link>
          <span>{place ? t('boards.composition.kindLocation', {kind,location:place}) : kind}</span>
        </div>
        {configure && <button className="btn" type="button" onClick={() => configure(board.id)}
          aria-label={t('boards.composition.configureBoard', {name:board.name})}><Icon name="settings" />
          {t('boards.settings')}</button>}
      </li>;
    })}
  </ul>;
}

export function BoardDirectory({project, configure, revision = 0}: {
  project?: Project; configure?: (id: string) => void; revision?: number;
}) {
  const {t} = useText();
  const {user, projectVersion} = useSession();
  const [params] = useSearchParams();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const demo = useDemoMode();
  const personal = !demo && !project && params.get('location') === 'personal';
  const path = project ? projectBoardsPath(project.id) : '/boards' + (personal ? '?location=personal' : '');
  const boards = useBoardPages<BoardSummary>(path, revision);
  const projects = usePages<Project>(project ? null : '/projects', projectVersion);
  const canCreate = !demo && !project?.archived && !!user?.actions?.includes('board.configure');

  return (
    <div className="board-directory stack">
      {!project && <HeaderContextSlot><WorkspaceBreadcrumbs section="boards.tab" /></HeaderContextSlot>}
      <Title title={t(project ? 'boards.composition.projectSettings' : 'boards.tab')}>
        {canCreate && <button className="btn primary" type="button" onClick={() => setCreating(true)}>
          <Icon name="plus" />{t('boards.createBoard')}
        </button>}
      </Title>
      {!demo && !project && <>
        <p className="muted">{t('boards.composition.directoryHelp')}</p>
        <nav className="agile-view-toggle board-directory-tabs" aria-label={t('boards.tab')}>
          <Link to="/boards" aria-current={!personal ? 'page' : undefined}>{t('boards.composition.allBoards')}</Link>
          <Link to="/boards?location=personal" aria-current={personal ? 'page' : undefined}>
            {t('boards.composition.personalBoards')}
          </Link>
        </nav>
      </>}
      <Notice error={boards.error} />
      {!boards.loaded && !boards.error && <Loading />}
      {boards.loaded && !boards.items.length && <p className="notice">
        {t(project ? 'boards.noBoards' : personal ? 'boards.composition.personalEmpty' : 'boards.composition.directoryEmpty')}
      </p>}
      {!!boards.items.length && <DirectoryRows items={boards.items} projects={project ? [project] : projects.items} configure={configure} />}
      {boards.hasMore && <More busy={boards.busy} more={boards.more} />}
      {creating && <BoardCreateDialog project={project} close={() => setCreating(false)} created={({id}) => {void navigate(workspaceBoardPath(id));}} />}
    </div>
  );
}
