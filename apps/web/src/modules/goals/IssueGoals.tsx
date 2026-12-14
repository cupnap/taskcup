import {useEffect, useRef, useState} from 'react';
import {goalOptionsSchema, type Goal, type Issue, type IssueScreens, type IssueSummary, type Project} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {createPortal} from 'react-dom';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog} from '../issue-config/controls';
import {Detail, Editor} from '../issues/Fields';
import {issuePath, patchIssue, projectPath, useDelayed} from '../issues/api';
import {More} from '../issues/common';
import {fieldOnScreen} from '../screens/issue-ui';
import {GoalEditor} from './GoalEditor';
import {goalOptionsPath, goalPath, pastedGoalPath} from './paths';

const linkedGoal = goalOptionsSchema.shape.items.element
  .pick({id: true, name: true, projectId: true, projectName: true}).partial({projectName: true});
type GoalLink = ReturnType<typeof linkedGoal.parse>;
const linkedGoals = linkedGoal.array();
const formKey = 'goals';

export function goalsOf(issue: Issue | IssueSummary) {
  const parsed = linkedGoals.safeParse(issue.extensions?.goals);
  return parsed.success ? parsed.data : [];
}

export function readGoalIds(form: FormData) {
  return form.getAll(formKey).filter((id): id is string => typeof id === 'string');
}

export function goalChange(form: FormData, original: readonly GoalLink[]) {
  const value = readGoalIds(form);
  const expected = original.map(goal => goal.id);
  const baseline = new Set(expected);
  const patch = value.length !== expected.length || value.some(id => !baseline.has(id)) ? {ids: value, expected} : undefined;
  return {value, patch};
}

function selectionScope(projectId: string, goal: GoalLink) {
  return goal.projectId !== projectId ? goal.projectName : undefined;
}

function GoalChips({projectId, items, remove}: {
  projectId: string; items: readonly GoalLink[]; remove?: (id: string) => void;
}) {
  const {t} = useText();
  return <div className="goals-chips">
    {items.map(goal => {
      const scope = selectionScope(projectId, goal);
      return <span key={goal.id} className="goals-chip">
        {remove ? <span>{goal.name}</span> : <Link to={goalPath(goal.projectId, goal.id)}>{goal.name}</Link>}
        {scope && <small className="goals-chip-project muted">{scope}</small>}
        {remove && <button type="button" className="icon-btn" aria-label={t('goals.unselect', {name: goal.name})}
          onClick={() => remove(goal.id)}>
          <Icon name="close" />
        </button>}
      </span>;
    })}
  </div>;
}

export function GoalPicker({projectId, initial = [], inline = false, focus = false, canCreate = false}: {
  projectId: string; initial?: readonly GoalLink[]; inline?: boolean; focus?: boolean; canCreate?: boolean;
}) {
  const {t} = useText();
  const [expanded, setExpanded] = useState(inline);
  const [selected, setSelected] = useState(initial);
  const [search, setSearch] = useState('');
  const [revision, setRevision] = useState(0);
  const [creating, setCreating] = useState(false);
  const searchField = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    const frame = requestAnimationFrame(() => searchField.current?.querySelector('input')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  const q = useDelayed(search.trim());
  const address = expanded ? pastedGoalPath(q) : null;
  const exact = useResource<Goal>(address);
  const project = useResource<Project>(creating ? projectPath(projectId) : null);
  const result = usePages<GoalLink>(expanded && !address ? goalOptionsPath + '?' + new URLSearchParams({q: q.slice(0, 254)}) : null, revision);
  const options = address ? (exact.data && !exact.data.archivedAt ? [exact.data] : []) : result.items;
  const loading = address ? !exact.data && !exact.error : !result.loaded && !result.error;
  const ids = new Set(selected.map(goal => goal.id));
  const remove = (id: string) => setSelected(current => current.filter(goal => goal.id !== id));
  useProjectEvents(expanded ? projectId : undefined, event => {
    if (event.type === 'goals.changed') setRevision(value => value + 1);
  });
  return <fieldset className="goals-picker">
    <legend className={inline ? 'sr-only' : undefined}>{t('goals.field')}</legend>
    {selected.length > 0 && <GoalChips projectId={projectId} items={selected} remove={remove} />}
    <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{t('goals.picker')}</summary>
      {expanded && <div className="goals-picker-content">
        <div ref={searchField}>
          <Input type="search" label={t('goals.search')} hint="goals.pasteHint" value={search} maxLength={350}
            onKeyDown={event => {if (event.key === 'Enter') event.preventDefault();}}
            onChange={event => setSearch(event.currentTarget.value)} />
        </div>
        {loading && <Loading />}
        {!loading && !options.length && !result.error && !exact.error && <p role="status" className="muted">
          {t(q ? 'goals.noMatches' : 'goals.empty')}
        </p>}
        {options.length > 0 && <div className="goals-picker-options">
          {options.map(goal => {
            const scope = selectionScope(projectId, goal);
            return <label key={goal.id}>
              <input type="checkbox" checked={ids.has(goal.id)}
                disabled={ids.size >= 100 && !ids.has(goal.id)}
                onChange={event => {
                  if (event.currentTarget.checked) setSelected(current => [...current, goal]);
                  else remove(goal.id);
                }} />
              <span>{goal.name}{scope && <small className="muted">{scope}</small>}</span>
            </label>;
          })}
        </div>}
        {result.hasMore && <More busy={result.busy} more={result.more} />}
        {canCreate && <button className="text-btn" type="button" disabled={ids.size >= 100} onClick={() => {
          if (project.error) project.refresh();
          else if (!creating) setCreating(true);
        }}>
          <Icon name="plus" />{t('goals.create')}
        </button>}
        {creating && !project.data && !project.error && <Loading />}
        <Notice error={exact.error ?? result.error ?? project.error} />
      </div>}
    </details>
    {creating && project.data && createPortal(
      <div onKeyDown={event => {if (event.key === 'Escape') event.stopPropagation();}}>
        <GoalEditor project={project.data} draft={{}} close={() => setCreating(false)} saved={goal => {
          setSelected(current => [...current, goal]);
          setCreating(false);
          setRevision(value => value + 1);
        }} />
      </div>, document.body)}
    {selected.map(goal => <input type="hidden" key={goal.id} name={formKey} value={goal.id} />)}
  </fieldset>;
}

function GoalValue({issue}: {issue: IssueSummary}) {
  const {t} = useText();
  const values = goalsOf(issue);
  return values.length ? <GoalChips projectId={issue.projectId} items={values} /> : <span className="muted">{t('issues.none')}</span>;
}

async function saveGoals(issue: Issue, form: FormData, original: readonly GoalLink[]) {
  const {patch} = goalChange(form, original);
  return patch ? patchIssue(issue.key, {extensions: {goals: patch}}) : issue;
}

export function IssueGoals({issue, refresh}: {issue: Issue; refresh: () => void}) {
  const [initial, setInitial] = useState<GoalLink[]>([]);
  const canView = issue.actions.includes('goals.view');
  if (!canView) return null;
  return <Detail message="goals.field">
    <Editor message="goals.field" value={<GoalValue issue={issue} />} editable={issue.actions.includes('issue.edit')}
      onOpen={() => setInitial(goalsOf(issue))}
      save={async data => {
        await saveGoals(issue, data, initial);
        refresh();
      }}>
      <GoalPicker projectId={issue.projectId} initial={initial} inline focus canCreate={issue.actions.includes('goals.manage')} />
    </Editor>
  </Detail>;
}

function ListGoalEditor({summary, close, saved}: {
  summary: IssueSummary; close: () => void; saved: (issue: Issue) => void;
}) {
  const {t} = useText();
  const path = issuePath(summary.key);
  const issue = useResource<Issue>(path);
  const screen = useResource<IssueScreens>(path + '/screens');
  const task = useTask();
  const value = issue.data;
  const editable = !!value && value.actions.includes('goals.view') && value.actions.includes('issue.edit')
    && !!screen.data && fieldOnScreen(screen.data.edit, 'goals');
  const error = issue.error ?? screen.error ?? (value && screen.data && !editable ? 'FORBIDDEN' : undefined);
  return <Dialog title={t('issues.editField', {field: t('goals.field')})} close={close} busy={task.busy}>
    <Notice error={error} />
    {!error && !editable && <Loading />}
    {editable && value && <form className="goals-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const data = new FormData(event.currentTarget);
      void task.run(async () => {
        saved(await saveGoals(value, data, goalsOf(value)));
        close();
      });
    }}>
      <GoalPicker projectId={value.projectId} initial={goalsOf(value)} inline focus canCreate={value.actions.includes('goals.manage')} />
      <Notice error={task.error} />
      <div className="goals-controls">
        <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy}>{t('issues.save')}</button>
      </div>
    </form>}
  </Dialog>;
}

export function ListIssueGoals({issue, project, refresh}: {issue: IssueSummary; project: Project; refresh: (issueId: string) => void}) {
  const {t} = useText();
  const [open, setOpen] = useState(false);
  const [edited, setEdited] = useState<{original: IssueSummary; issue: Issue}>();
  const editable = project.actions.includes('issue.edit') && project.actions.includes('goals.view');
  return <div className="goals-cell">
    <GoalValue issue={edited?.original === issue ? edited.issue : issue} />
    {editable && <button type="button" className="icon-btn" aria-label={t('issues.editField', {field: t('goals.field')})}
      onClick={() => setOpen(true)}><Icon name="fields" /></button>}
    {open && <ListGoalEditor summary={issue} close={() => setOpen(false)} saved={value => {
      setEdited({original: issue, issue: value});
      refresh(issue.id);
    }} />}
  </div>;
}
