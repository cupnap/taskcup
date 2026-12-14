import {useEffect, useLayoutEffect, useRef, useState, type FormEvent} from 'react';
import {issueHierarchyLevel, type IssueOptions, type IssueSearchResult, type Project, type TimelineRow, type TimelineSnapshot} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {codeOf, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {createIssue, issuePage, patchIssue} from '../issues/api';
import {IssueDialog, IssuePicker} from '../issues/common';
import {openIssueCreator} from '../issues/Toolbar';
import {addTimelineDependency, removeTimelineDependency} from './api';
import type {TimelineDates} from './calendar';

type Dependency = TimelineSnapshot['dependencies'][number];

export async function saveTimelineDates(projectId: string, row: TimelineRow, dates: TimelineDates) {
  const patch = {
    ...(dates.dueDate !== row.dueDate ? {dueDate: dates.dueDate} : {}),
    ...(dates.startDate !== row.startDate ? {extensions: {startDate: dates.startDate}} : {}),
  };
  if (Object.keys(patch).length)
    await patchIssue(row.key, {...patch, expected: {projectId, version: row.version}});
}

export function TimelineDateDialog({projectId, row, close, saved, reload}: {
  projectId: string; row: TimelineRow; close: () => void; saved: () => void; reload: () => void;
}) {
  const {t} = useText();
  const [startDate, setStart] = useState(row.startDate ?? '');
  const [dueDate, setDue] = useState(row.dueDate ?? '');
  const emptyOrOrdered = !startDate || !dueDate || startDate <= dueDate;
  const task = useTask();
  const stale = task.error === 'ISSUE_EDIT_STALE';
  const form = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {form.current?.querySelector<HTMLInputElement>('input[type=text]')?.focus();}, []);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy || !emptyOrOrdered || stale) return;
    void task.run(async () => {
      try {
        await saveTimelineDates(projectId, row, {startDate: startDate || null, dueDate: dueDate || null});
      } catch (cause) {
        if (codeOf(cause) === 'ISSUE_EDIT_STALE') reload();
        throw cause;
      }
      saved();
    });
  }
  return <IssueDialog title={t('timeline.dateDialog', {key: row.key})} close={close}>
    <form ref={form} className="timeline-form" onSubmit={save}>
      <DateInput label={t('timeline.dateStart')} value={startDate} onValueChange={setStart} autoFocus />
      <DateInput label={t('timeline.dateDue')} value={dueDate} onValueChange={setDue} />
      {!emptyOrOrdered && <p className="notice error" role="alert">{t('timeline.dateOrder')}</p>}
      <Notice error={task.error} />
      <div className="issue-actions">
        <button className="btn primary" type="submit" disabled={task.busy || !emptyOrOrdered || stale}>{t('timeline.dateSave')}</button>
        <button className="btn" type="button" onClick={close}>{t('issues.cancel')}</button>
      </div>
    </form>
  </IssueDialog>;
}

function issueReference(row: TimelineRow | undefined, projectId: string): IssueSearchResult | null {
  return row ? {id: row.id, key: row.key, title: row.title, projectId} : null;
}

export function TimelineDependencyCreate({projectId, initialSource, initialTarget, close, saved}: {
  projectId: string; initialSource?: TimelineRow; initialTarget?: TimelineRow; close: () => void; saved: () => void;
}) {
  const {t} = useText();
  const [source, setSource] = useState(() => issueReference(initialSource, projectId));
  const [target, setTarget] = useState(() => issueReference(initialTarget, projectId));
  const task = useTask();
  const canSave = source && target && source.id !== target.id;
  const form = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => {form.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus();}, []);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave || task.busy) return;
    void task.run(async () => {
      await addTimelineDependency(source.key, target.key);
      saved();
    });
  }
  return <IssueDialog title={t('timeline.dependencyCreate')} close={close}>
    <form ref={form} className="timeline-form" onSubmit={save}>
      <IssuePicker projectId={projectId} value={source} onChange={setSource} excludedId={target?.id}
        label={t('timeline.dependencySource')} />
      <IssuePicker projectId={projectId} value={target} onChange={setTarget} excludedId={source?.id}
        label={t('timeline.dependencyTarget')} />
      <Notice error={task.error} />
      <div className="issue-actions">
        <button className="btn primary" type="submit" disabled={!canSave || task.busy}>{t('timeline.dependencyCreate')}</button>
        <button className="btn" type="button" onClick={close}>{t('issues.cancel')}</button>
      </div>
    </form>
  </IssueDialog>;
}

export function TimelineDependencyDetail({dependencies, parentKey, canRemove, close, removed}: {
  dependencies: readonly Dependency[]; parentKey?: string; canRemove: boolean; close: () => void; removed: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const title = parentKey ? t('timeline.chart.dependencies', {key: parentKey}) : t('timeline.dependencyDialog');
  return <IssueDialog title={title} close={close}>
    <ul className="timeline-dependency-list">
      {dependencies.map(({id, sourceKey, targetKey, conflict}) => <li className="timeline-form" key={id}>
        <strong>{t('timeline.dependencyDirection', {source: sourceKey, target: targetKey})}</strong>
        <div className="issue-actions">
          <Link to={issuePage(sourceKey)}>{sourceKey}</Link><Icon name="arrow" /><Link to={issuePage(targetKey)}>{targetKey}</Link>
        </div>
        {conflict && <p className="timeline-conflict-message"><Icon name="warning" />{t('timeline.dependencyOverlap')}</p>}
        {canRemove && <div className="issue-actions">
          <button type="button" className="btn danger" disabled={task.busy}
            aria-label={parentKey ? t('timeline.dependencyRemoveNamed', {source: sourceKey, target: targetKey}) : undefined}
            onClick={() => void task.run(async () => {
              await removeTimelineDependency(sourceKey, id);
              removed();
            })}>{t('timeline.dependencyRemove')}</button>
        </div>}
      </li>)}
    </ul>
    <Notice error={task.error} />
  </IssueDialog>;
}

export function TimelineInlineCreator({project, options, level, parent, created, cancel}: {
  project: Project; options: IssueOptions; level: number; parent: TimelineRow | null; created: () => void; cancel: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [title, setTitle] = useState('');
  const [typeId, setType] = useState('');
  const [createdIssue, setCreatedIssue] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const targetLevel = parent ? parent.hierarchyLevel - 1 : level;
  const matchingTypes = options.types.filter(type => issueHierarchyLevel(type) === targetLevel);
  const types = parent || matchingTypes.length > 0 ? matchingTypes : options.types.filter(type => issueHierarchyLevel(type) === 0);
  const type = types.find(item => item.id === typeId) ?? types.find(item => item.isDefault) ?? types[0];
  const titleLabel = parent ? t('timeline.inlineChildTitle', {key: parent.key})
    : type?.epic ? t('timeline.inlineEpicTitle')
    : type && issueHierarchyLevel(type) > 1 ? t('timeline.inlineParentTitle', {type: type.name})
    : t('timeline.inlineIssueTitle');
  useEffect(() => {
    if (parent) form.current?.querySelector('input')?.focus();
  }, [parent]);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!title.trim() || !type || task.busy) return;
    setCreatedIssue(false);
    void task.run(async () => {
      const complete = () => {setTitle(''); setCreatedIssue(true); created();};
      try {
        await createIssue(project.id, {title, typeId: type.id, parentId: parent?.id});
      } catch (cause) {
        if (!['SCREEN_FIELD_REQUIRED','CUSTOMFIELD_REQUIRED'].includes(codeOf(cause))) throw cause;
        openIssueCreator({
          projectId: project.id,
          parent: parent ? {
            id: parent.id, key: parent.key, title: parent.title, projectId: project.id,
            type: {subtask: false, epic: parent.epic, hierarchyLevel: parent.hierarchyLevel},
          } : undefined,
          title, type, created: complete,
        });
        return;
      }
      complete();
    });
  }
  if (!type) return null;
  return <form ref={form} className="timeline-create" onSubmit={submit}>
    <div className="timeline-create-row">
      <Input label={titleLabel} value={title} maxLength={255} required onChange={event => setTitle(event.target.value)} />
      {types.length > 1 && <Field label={t('timeline.chooseChildType')}>
        <select value={type.id} onChange={event => setType(event.target.value)}>
          {types.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>}
      <button className="btn primary" type="submit" disabled={!title.trim() || task.busy}>
        <Icon name="plus" />{t('timeline.inlineAdd')}
      </button>
      {parent && <button className="btn" type="button" onClick={cancel}>{t('issues.cancel')}</button>}
    </div>
    <Notice error={task.error} success={createdIssue ? 'timeline.inlineCreated' : undefined} />
  </form>;
}
