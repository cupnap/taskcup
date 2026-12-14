import { useId, useRef, useState, type DragEvent } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import {
  screenAssignmentSchema, screenLayoutSchema, screenSectionSchema, type IssueType, type Project,
  type ScreenAssignment, type ScreenLayout, type ScreenLayoutSettings,
} from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { ChoiceSelect, MoreChoices, OrderButtons, useScreenLabels, type Choice } from './controls';

type LayoutField = ScreenLayout['fields'][number];
type Section = LayoutField['section'];
const sections = screenSectionSchema.options;
const columns = [sections.slice(0, 2), sections.slice(2)];
const layoutFieldType = 'application/x-taskcup-layout-field';
const defaultCardOrder = [
  'description', 'statusId', 'resolutionId', 'typeId', 'priorityId', 'assigneeId', 'authorId',
  'labels', 'dueDate', 'parentId', 'components', 'fixVersions', 'affectedVersions', 'storyPoints',
  'creator', 'startDate', 'environment', 'epicName', 'epicColor', 'epicStatus', 'createdAt', 'updatedAt', 'resolvedAt',
];

export function ProjectScreens() {
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const {t} = useText();
  const path = base + '/screens';
  const settings = useResource<ScreenAssignment>(path + '/settings');
  const issueTypes = useResource<Pick<IssueType, 'id' | 'name' | 'isDefault'>[]>(path + '/types');
  const [search, updateSearch] = useSearchParams();
  const selected = search.get('typeId');
  const types = issueTypes.data ?? [];
  const type = types.find(option => option.id === selected) ?? types.find(option => option.isDefault) ?? types[0];
  const [revision, revise] = useState(0);
  const assignmentError = settings.error;
  const optionsError = issueTypes.error;
  const readOnly = project.archived;
  return <div className="screen-settings">
    <h2>{t('screens.project')}</h2>
    {readOnly && <p className="muted">{t('screens.archived')}</p>}
    <Notice error={assignmentError} />
    {!settings.data && !assignmentError && <Loading />}
    {settings.data && <Assignment key={path + '/' + settings.data.version} path={path} initial={settings.data} readOnly={readOnly}
      saved={() => revise(value => value + 1)} reload={settings.refresh} />}
    <section className="panel screen-settings-panel">
      <h3>{t('screens.layout')}</h3>
      <Notice error={optionsError} />
      {!issueTypes.data && !optionsError && <Loading />}
      {issueTypes.data && !type && <p className="muted">{t('screens.noType')}</p>}
      {type && <>
        <ChoiceSelect label={t('screens.issueType')} value={type.id} placeholder={t('screens.choose')}
          fallback={t('screens.choose')} choices={types} change={next => {
            const params = new URLSearchParams(search);
            if (next) params.set('typeId', next);
            else params.delete('typeId');
            updateSearch(params);
          }} />
        <LayoutForType key={path + '/' + type.id + '/' + revision} path={path + '/layout/' + type.id} readOnly={readOnly} />
      </>}
    </section>
  </div>;
}

function Assignment({path, initial, readOnly, reload, saved}: {
  path: string; initial: ScreenAssignment; readOnly?: boolean; reload: () => void; saved: () => void;
}) {
  const {t} = useText();
  const [current, setCurrent] = useState(initial);
  const [selected, select] = useState(initial.schemeId ?? '');
  const result = usePages<Choice>(path + '/schemes');
  const task = useTask();
  return <form className="panel screen-settings-panel" onSubmit={event => {
    event.preventDefault();
    if (readOnly || task.busy || (current.schemeId ?? '') === selected) return;
    void task.run(async () => {
      const next = await send<ScreenAssignment>(path + '/scheme', 'PUT', screenAssignmentSchema, {
        version: current.version, schemeId: selected || null,
      });
      setCurrent(next);
      select(next.schemeId ?? '');
      saved();
    }, 'screens.assignmentSaved');
  }}>
    <h3>{t('screens.assignment')}</h3>
    <p className="muted">{t('screens.assignmentHint')}</p>
    <ChoiceSelect label={t('screens.type-screen-schemes')} value={selected} placeholder={t('screens.builtIn')}
      fallback={t('screens.schemeUnavailable')} choices={result.items} disabled={readOnly || task.busy}
      change={id => {task.clear(); select(id);}} />
    <MoreChoices choices={result} />
    <Notice error={task.error} success={task.success} />
    {!readOnly && <div className="screen-actions">
      {task.error === 'SCREEN_STALE' && <button type="button" className="text-btn" onClick={() => {
        task.clear();
        reload();
        saved();
      }}>{t('screens.reload')}</button>}
      <button type="submit" className="btn primary" disabled={task.busy || selected === (current.schemeId ?? '')}>{t('screens.save')}</button>
    </div>}
  </form>;
}

function LayoutForType({path, readOnly}: {path: string; readOnly?: boolean}) {
  const result = useResource<ScreenLayoutSettings>(path);
  if (result.error) return <Notice error={result.error} />;
  if (!result.data) return <Loading />;
  return <LayoutEditor key={path + '/' + result.data.version} path={path} initial={result.data} readOnly={readOnly} reload={result.refresh} />;
}

function layoutFields(settings: ScreenLayoutSettings): LayoutField[] {
  const ordered = settings.view?.tabs.flatMap(tab => tab.fields) ?? defaultCardOrder;
  const available = new Set(settings.available.map(({id}) => id));
  const chosen = settings.fields.filter(({field}) => available.has(field));
  const current = new Set(chosen.map(({field}) => field));
  const all = new Set([...ordered, ...available]);
  for (const field of all) {
    if (!available.has(field) || current.has(field)) continue;
    const section = field === 'description' ? 'description' : 'context';
    chosen.push({field, section});
  }
  return chosen;
}

function LayoutEditor({path, initial, readOnly, reload}: {
  path: string; initial: ScreenLayoutSettings; readOnly?: boolean; reload: () => void;
}) {
  const {t, number} = useText();
  const nameOf = useScreenLabels();
  const id = useId();
  const [saved, setSaved] = useState(initial);
  const [fields, setFields] = useState(() => layoutFields(initial));
  const [dragged, setDragged] = useState<string>();
  const [moveStatus, setMoveStatus] = useState('');
  const [dropTarget, setDropTarget] = useState<{section: Section; field?: string}>();
  const sectionSelects = useRef(new Map<string, HTMLSelectElement>());
  const task = useTask();
  const changed = JSON.stringify(fields) !== JSON.stringify(layoutFields(saved));
  const disabled = !!readOnly || task.busy;
  const names = saved.available;

  function move(field: string, section: Section, before?: string, restoreFocus?: boolean) {
    if (disabled || field === before) return;
    const previous = fields.find(item => item.field === field);
    if (!previous) return;
    const next = fields.filter(item => item.field !== field);
    const siblings = next.filter(item => item.section === section);
    const index = before ? next.findIndex(item => item.field === before)
      : siblings.length ? next.indexOf(siblings[siblings.length - 1]!) + 1 : next.length;
    next.splice(index < 0 ? next.length : index, 0, {field, section});
    task.clear();
    setFields(next);
    const position = next.filter(item => item.section === section).findIndex(item => item.field === field);
    setMoveStatus(t('screens.layoutMoved', {
      name: nameOf(field, names), section: t(`screens.section.${section}`), position: number(position + 1),
    }));
    if (restoreFocus) requestAnimationFrame(() => sectionSelects.current.get(field)?.focus());
  }
  function releaseDrag() {
    setDragged(undefined);
    setDropTarget(undefined);
  }
  function catchDrag(event: DragEvent, section: Section, field?: string) {
    if (disabled || !event.dataTransfer.types.includes(layoutFieldType) || dragged === field && !!field) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget(old => old?.section === section && old.field === field ? old : {section, field});
  }
  function drop(event: DragEvent, section: Section, field?: string) {
    const id = event.dataTransfer.getData(layoutFieldType);
    if (disabled || !id) return;
    event.preventDefault();
    event.stopPropagation();
    move(id, section, field);
    releaseDrag();
  }
  function store(next: LayoutField[]) {
    if (disabled) return;
    void task.run(async () => {
      const updated = await send<ScreenLayoutSettings>(path, 'PUT', screenLayoutSchema, {version: saved.version, fields: next});
      setSaved(updated);
      setFields(layoutFields(updated));
    }, 'screens.layoutSaved');
  }
  function restoreCurrent() {
    setFields(layoutFields(saved));
    task.clear();
    reload();
  }

  function renderSection(section: Section) {
    const siblings = fields.filter(item => item.section === section);
    const target = dropTarget?.section === section;
    return <section key={section} className="screen-layout-lane" data-target={target || undefined}
      aria-labelledby={id + '-' + section} onDragOver={event => catchDrag(event, section)} onDrop={event => drop(event, section)}>
      <header>
        <h4 id={id + '-' + section}>{t(`screens.section.${section}`)}</h4>
        <p className="muted">{t(`screens.hint.${section}`)}</p>
      </header>
      {siblings.length ? <ul className="screen-field-list">
        {siblings.map(({field}, index) => {
          const name = nameOf(field, names);
          return <li key={field} className="screen-setting-field-row screen-layout-field"
            draggable={!disabled} data-dragged={dragged === field || undefined}
            data-insert={target && dropTarget?.field === field || undefined}
            onDragStart={event => {
              if (disabled) return;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData(layoutFieldType, field);
              setDragged(field);
            }} onDragEnd={releaseDrag} onDragOver={event => catchDrag(event, section, field)}
            onDrop={event => drop(event, section, field)}>
            <div className="screen-layout-field-name">
              {!readOnly && <Icon name="menu" />}
              <strong>{name}</strong>
            </div>
            {!readOnly && <>
              <OrderButtons name={name} disabled={disabled}
                before={index > 0 ? () => move(field, section, siblings[index - 1]!.field, true) : undefined}
                after={index + 1 < siblings.length ? () => move(field, section, siblings[index + 2]?.field, true) : undefined} />
              <select disabled={disabled} value={section}
                ref={element => {if (element) sectionSelects.current.set(field, element); else sectionSelects.current.delete(field);}}
                aria-label={t('screens.moveSection', {name})}
                onChange={event => {
                  const next = screenSectionSchema.safeParse(event.target.value);
                  if (next.success) move(field, next.data, undefined, true);
                }}>
                {sections.map(option => <option key={option} value={option}>{t(`screens.section.${option}`)}</option>)}
              </select>
            </>}
          </li>;
        })}
      </ul> : <p className="muted screen-lane-empty">{t(dragged ? 'screens.dropField' : 'screens.noFields')}</p>}
    </section>;
  }

  return <form className="screen-layout" onSubmit={event => {event.preventDefault(); if (changed) store(fields);}}>
    <div className="screen-layout-notes">
      <p className="muted">{t('screens.layoutScreen', {name: saved.view?.name ?? t('screens.builtIn')})}</p>
      {!readOnly && <p className="muted">{t('screens.layoutHint')}</p>}
    </div>
    <span role="status" className="sr-only">{moveStatus}</span>
    <div className="screen-layout-grid">
      {columns.map(column => <div className="screen-layout-column" key={column[0]}>
        {column.map(renderSection)}
      </div>)}
    </div>
    <Notice error={task.error} success={task.success} />
    {!readOnly && <div className="screen-actions">
      {task.error === 'SCREEN_STALE' && <button type="button" className="text-btn" onClick={restoreCurrent}>{t('screens.reload')}</button>}
      <button type="button" className="btn" disabled={disabled || (!saved.fields.length && !changed)} onClick={() => {
        if (saved.fields.length) store([]);
        else {task.clear(); setFields(layoutFields(saved));}
      }}>{t('screens.resetLayout')}</button>
      <button type="submit" className="btn primary" disabled={disabled || !changed}>{t('screens.save')}</button>
    </div>}
  </form>;
}
