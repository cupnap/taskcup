import {
  useId, useRef, useState, type CSSProperties, type DragEvent,
} from 'react';
import {useDemoMode} from '../demo/Demo';
import {Link, useOutletContext} from 'react-router-dom';
import {calendarDateChangeSchema, type IssueCreation, type IssueOptions, type Project, type ScheduleDatePatch, type ScheduleEntry} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {DateInput} from '../../ui/DateInput';
import {formatCalendarDay, zonedDateTime} from '../../ui/DateTimeInput';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {createIssue, issueFormText, issuePage, useDelayed, useIssueMembers, useIssueOptions} from '../issues/api';
import {openIssueCreator} from '../issues/create-request';
import {SecurityDialog} from '../mfa/Dialog';
import {coversDate, datePatch, monthOf, monthWeeks, shiftMonth, weekLanes, type DragPart} from './schedule-model';
import './Calendar.css';

const visibleLanes = 4;
type Drag = {issue: ScheduleEntry; part: DragPart};
type DragStart = (event: DragEvent, issue: ScheduleEntry, part: DragPart) => void;
type Filters = {q: string; statusId: string; priorityId: string; assigneeId: string};

export function CalendarView() {
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const readOnly = useDemoMode();
  return <Calendar key={project.id} project={project} base={base} readOnly={readOnly} />;
}

function Calendar({project, base, readOnly}: {project: Project; base: string; readOnly: boolean}) {
  const {locale, timeZone, t, number, firstDayOfWeek, direction} = useText();
  const {user} = useSession();
  const today = zonedDateTime(new Date().toISOString(), timeZone).day;
  const [month, setMonth] = useState(() => monthOf(today));
  const [selected, select] = useState(today);
  const [version, setVersion] = useState(0);
  const [showUnscheduled, toggleUnscheduled] = useState(false);
  const [creating, create] = useState(false);
  const [createdIssue, reportCreated] = useState<IssueCreation>();
  const [editing, edit] = useState<ScheduleEntry>();
  const [filters, setFilters] = useState<Filters>({q: '', statusId: '', priorityId: '', assigneeId: ''});
  const [dropTarget, markDropTarget] = useState('');
  const drag = useRef<Drag | undefined>(undefined);
  const inFlight = useRef(false);
  const monthHeading = useRef<HTMLHeadingElement>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const openedEditor = useRef<HTMLButtonElement | undefined>(undefined);
  const unscheduledId = useId();
  const task = useTask();
  const options = useIssueOptions(project.id);
  const weeks = monthWeeks(month, locale, firstDayOfWeek);
  const query = new URLSearchParams();
  const q = useDelayed(filters.q.trim());
  for (const [key, value] of Object.entries({...filters, q})) if (value) query.set(key, value);
  const path = base + '/views/calendar';
  const monthQuery = new URLSearchParams(query);
  monthQuery.set('from', weeks[0]![0]!);
  monthQuery.set('to', weeks.at(-1)!.at(-1)!);
  const schedule = usePages<ScheduleEntry>(path + '?' + monthQuery, version);
  const unscheduled = usePages<ScheduleEntry>(showUnscheduled ? path + '/unscheduled?' + query : null, version);
  const canEdit = !readOnly && !user?.anonymous && !project.archived && project.actions.includes('issue.edit');
  const canCreate = !readOnly && !user?.anonymous && !project.archived && project.actions.includes('issue.create');
  const agenda = schedule.items.filter(issue => coversDate(issue, selected));

  const refresh = () => setVersion(previous => previous + 1);
  useProjectEvents(project.id, event => {
    if (event.type.startsWith('issue.') || event.type.startsWith('issue-ops.') || event.type === 'permissions.changed') refresh();
    if (event.type === 'workflow.published' || event.type === 'issue-config.project.changed') {
      options.refresh();
      refresh();
    }
  }, refresh);

  function showMonth(value: string, day = value) {
    setMonth(value);
    select(day);
    create(false);
  }
  function closeCreate() {
    create(false);
    requestAnimationFrame(() => createTrigger.current?.focus());
  }
  function changeFilter<K extends keyof Filters>(field: K, value: Filters[K]) {
    setFilters(previous => ({...previous, [field]: value}));
  }
  function openEditor(issue: ScheduleEntry, focus: HTMLButtonElement) {
    openedEditor.current = focus;
    task.clear();
    edit(issue);
  }
  function closeEditor() {
    edit(undefined);
    requestAnimationFrame(() => {
      const trigger = openedEditor.current;
      if (trigger?.isConnected) trigger.focus();
      else monthHeading.current?.focus();
    });
  }
  function save(issue: ScheduleEntry, patch: ScheduleDatePatch, done?: () => void) {
    if (!canEdit || inFlight.current) return;
    inFlight.current = true;
    void task.run(async () => {
      try {
        await send<void>(path + '/' + encodeURIComponent(issue.key) + '/dates', 'PATCH', calendarDateChangeSchema, {
          expected: {startDate: issue.startDate, dueDate: issue.dueDate}, ...patch,
        });
        done?.();
      } finally {
        inFlight.current = false;
        refresh();
      }
    }, 'workspace.saved');
  }
  const startDrag: DragStart = (event, issue, part) => {
    if (!canEdit || inFlight.current) {
      event.preventDefault();
      return;
    }
    drag.current = {issue, part};
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', issue.key);
    event.stopPropagation();
  };
  function finishDrag() {
    drag.current = undefined;
    markDropTarget('');
  }
  function allowDrop(event: DragEvent, day: string) {
    if (drag.current && datePatch(drag.current.issue, drag.current.part, day)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      markDropTarget(day);
    } else markDropTarget('');
  }
  function drop(event: DragEvent, day: string) {
    const current = drag.current;
    if (!current) return;
    event.preventDefault();
    finishDrag();
    const patch = datePatch(current.issue, current.part, day);
    if (patch) {
      select(day);
      save(current.issue, patch);
    }
  }
  const beginEdit = canEdit ? openEditor : undefined;

  return <section className="project-calendar" aria-label={t('views.calendar')} onDragEnd={finishDrag}>
    <CalendarFilters project={project} filters={filters} change={changeFilter} options={options.data} />
    <div className="schedule-toolbar">
      <div className="schedule-month-controls">
        <button type="button" className="icon-btn schedule-prev" aria-label={t('workspace.previousMonth')}
          disabled={month <= '0001-02-01'} onClick={() => showMonth(shiftMonth(month, -1))}><Icon name="chevron" /></button>
        <h2 ref={monthHeading} tabIndex={-1} aria-live="polite">
          {formatCalendarDay(month, locale, {day: undefined, month: 'long'})}
        </h2>
        <button type="button" className="icon-btn" aria-label={t('workspace.nextMonth')}
          disabled={month >= '9999-11-01'} onClick={() => showMonth(shiftMonth(month, 1))}><Icon name="chevron" /></button>
      </div>
      <div className="schedule-toolbar-actions">
        <button type="button" className="btn" onClick={() => showMonth(monthOf(today), today)}>{t('views.calendar.today')}</button>
        <button type="button" className="btn" aria-expanded={showUnscheduled} aria-controls={showUnscheduled ? unscheduledId : undefined}
          onClick={() => toggleUnscheduled(value => !value)}>
          <Icon name="calendar" />{t('views.calendar.unscheduled')}
        </button>
      </div>
    </div>
    <Notice error={schedule.error ?? options.error ?? (editing ? undefined : task.error)}
      success={!editing ? task.success : undefined} />
    <div className={'schedule-layout' + (showUnscheduled ? ' has-unscheduled' : '')}>
      <div className="schedule-main">
        {!schedule.loaded && !schedule.error && <Loading />}
        <div className="schedule-grid" aria-busy={schedule.busy}>
          <div className="schedule-weekdays">
            {weeks[0]!.map(day => <div key={day} title={formatCalendarDay(day, locale, {
              year: undefined, month: undefined, day: undefined, weekday: 'long',
            })}>{formatCalendarDay(day, locale, {year: undefined, month: undefined, day: undefined, weekday: 'short'})}</div>)}
          </div>
          {weeks.map(days => {
            const lanes = weekLanes(days, schedule.items);
            const shown = lanes.filter(lane => lane.row < visibleLanes);
            const rows = Math.max(1, ...shown.map(({row}) => row + 1));
            const dayAt = (event: DragEvent) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              const offset = direction === 'rtl' ? bounds.right - event.clientX : event.clientX - bounds.left;
              return days[Math.max(0, Math.min(6, Math.floor(7 * offset / bounds.width)))]!;
            };
            return <div className="schedule-week" style={{'--schedule-lanes': rows} as CSSProperties} key={days[0]}
              onDragOver={event => allowDrop(event, dayAt(event))} onDrop={event => drop(event, dayAt(event))}>
              {days.map((day, index) => {
                const count = lanes.filter(({start, end}) => start <= index && end >= index).length;
                const more = count - shown.filter(({start, end}) => start <= index && end >= index).length;
                const label = formatCalendarDay(day, locale, {month: 'long'});
                return <div key={day} data-calendar-date={day}
                  className={['schedule-day', monthOf(day) !== month && 'outside', day === selected && 'selected', day === dropTarget && 'drop-target'].filter(Boolean).join(' ')}
                  style={{gridColumn: index + 1}}>
                  <button type="button" className="schedule-day-button" aria-pressed={day === selected}
                    aria-current={day === today ? 'date' : undefined}
                    aria-label={t('views.calendar.dayCount', {day: label, count: number(count)})}
                    onClick={() => {select(day); create(false);}}>
                    <time dateTime={day}>{number(new Date(day).getUTCDate())}</time>
                    {more > 0 && <span className="schedule-day-overflow" aria-hidden="true">
                      {t('views.calendar.hiddenBars', {count: number(more)})}
                    </span>}
                    {count > 0 && <span className="schedule-day-dot" aria-hidden="true" />}
                  </button>
                </div>;
              })}
              {shown.map(({issue, start, end, row}) => <ScheduleBar key={issue.id} item={issue}
                start={start + 1} end={end + 2} row={row + 2} days={days} today={today}
                dragStart={canEdit && !task.busy ? startDrag : undefined} />)}
            </div>;
          })}
        </div>
        {schedule.hasMore && <button type="button" className="btn schedule-more" disabled={schedule.busy}
          onClick={schedule.more}>{t('views.calendar.moreMonth')}</button>}
        <section className="schedule-agenda" aria-label={formatCalendarDay(selected, locale, {month: 'long'})}>
          <div className="schedule-subheading">
            <h3><time dateTime={selected}>{formatCalendarDay(selected, locale, {month: 'long'})}</time></h3>
            {canCreate && !creating && <button ref={createTrigger} type="button" className="btn" onClick={() => {
              reportCreated(undefined);
              create(true);
            }}>
              <Icon name="plus" />{t('views.calendar.create')}
            </button>}
          </div>
          {creating && canCreate && <CalendarCreate day={selected} project={project} options={options.data}
            close={closeCreate} created={issue => {reportCreated(issue); refresh(); closeCreate();}} />}
          {createdIssue && <p className="notice success" role="status">
            {'hiddenBySecurity' in createdIssue
              ? t('issues.createdHidden', {key: createdIssue.key})
              : <Link to={issuePage(createdIssue.key)}>{t('views.calendar.created', {issue: createdIssue.key})}</Link>}
          </p>}
          {agenda.length > 0 && <ul className="schedule-items">
            {agenda.map(item => <ScheduleRow key={item.id} item={item} edit={beginEdit} today={today} />)}
          </ul>}
          {schedule.loaded && agenda.length === 0 && <p className="muted">{t('views.calendar.emptyDay')}</p>}
        </section>
      </div>
      {showUnscheduled && <aside id={unscheduledId} className="schedule-unscheduled" aria-label={t('views.calendar.unscheduled')}>
        <h3>{t('views.calendar.unscheduled')}</h3>
        <Notice error={unscheduled.error} />
        {!unscheduled.loaded && !unscheduled.error && <Loading />}
        {unscheduled.loaded && unscheduled.items.length === 0 && <p className="muted">{t('views.calendar.emptyUnscheduled')}</p>}
        {unscheduled.items.length > 0 && <ul className="schedule-items">
          {unscheduled.items.map(item => <ScheduleRow key={item.id} item={item} edit={beginEdit}
            dragStart={canEdit && !task.busy ? startDrag : undefined} today={today} />)}
        </ul>}
        {unscheduled.hasMore && <button type="button" className="btn schedule-more" disabled={unscheduled.busy}
          onClick={unscheduled.more}>{t('workspace.more')}</button>}
      </aside>}
    </div>
    {editing && canEdit && <DateEditor item={editing} busy={task.busy} error={task.error} close={closeEditor}
      save={patch => save(editing, patch, closeEditor)} />}
  </section>;
}

function CalendarFilters({project, options, filters, change}: {
  project: Project; options?: IssueOptions; filters: Filters;
  change: <K extends keyof Filters>(field: K, value: Filters[K]) => void;
}) {
  const {t} = useText();
  const {user} = useSession();
  const members = useIssueMembers(project.actions.includes('project.members.view') ? project.id : undefined);
  return <div className="schedule-filters" role="group" aria-label={t('issues.filters')}>
    <Input type="search" label={t('views.calendar.search')} maxLength={254}
      value={filters.q} onChange={event => change('q', event.currentTarget.value)} />
    <Field label={t('issues.field.status')}>
      <select value={filters.statusId} onChange={event => change('statusId', event.currentTarget.value)}>
        <option value="">{t('issues.anyStatus')}</option>
        {options?.statuses.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
    </Field>
    <Field label={t('issues.field.priority')}>
      <select value={filters.priorityId} onChange={event => change('priorityId', event.currentTarget.value)}>
        <option value="">{t('issues.anyPriority')}</option>
        {options?.priorities.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
      </select>
    </Field>
    <Field label={t('issues.field.assignee')}>
      <select value={filters.assigneeId} onChange={event => change('assigneeId', event.currentTarget.value)}>
        <option value="">{t('issues.anyAssignee')}</option>
        <option value="unassigned">{t('issues.unassigned')}</option>
        {user && !user.anonymous && <option value={user.id}>{t('views.calendar.assignedToMe')}</option>}
        {members.items.filter(member => member.userId !== user?.id).map(member =>
          <option key={member.userId} value={member.userId}>{member.name}</option>)}
      </select>
    </Field>
    {members.hasMore && <button type="button" className="text-btn schedule-more-assignees" disabled={members.busy}
      onClick={members.more}>{t('views.calendar.moreAssignees')}</button>}
  </div>;
}

function statusOf(item: ScheduleEntry, today: string) {
  return item.category !== 'done' && item.dueDate && item.dueDate < today ? 'overdue' : item.category;
}

function ScheduleBar({item, start, end, row, days, today, dragStart}: {
  item: ScheduleEntry; start: number; end: number; row: number; days: string[]; today: string; dragStart?: DragStart;
}) {
  const {t} = useText();
  const startVisible = days.includes(item.startDate ?? item.dueDate ?? '');
  const dueVisible = days.includes(item.dueDate ?? '');
  return <div data-calendar-key={item.key} className="schedule-bar" data-category={statusOf(item, today)}
    style={{gridColumn: start + ' / ' + end, gridRow: row}}
    draggable={!!dragStart} onDragStart={event => dragStart?.(event, item, 'move')}>
    {dragStart && startVisible && <span className="schedule-handle" title={t('views.calendar.startHandle', {issue: item.key})}
      draggable onDragStart={event => dragStart(event, item, 'start')} />}
    <Link draggable={!!dragStart} onDragStart={event => dragStart?.(event, item, 'move')}
      to={issuePage(item.key)} title={item.key + ' ' + item.title}>
      <code>{item.key}</code> <span>{item.title}</span>
    </Link>
    {dragStart && dueVisible && <span className="schedule-handle" title={t('views.calendar.dueHandle', {issue: item.key})}
      draggable onDragStart={event => dragStart(event, item, 'due')} />}
  </div>;
}

function ScheduleRow({item, edit, dragStart, today}: {
  item: ScheduleEntry; edit?: (issue: ScheduleEntry, focus: HTMLButtonElement) => void; dragStart?: DragStart; today: string;
}) {
  const {locale, t} = useText();
  const style = statusOf(item, today);
  return <li className="schedule-entry" data-category={style} draggable={!!dragStart}
    onDragStart={event => dragStart?.(event, item, 'move')}>
    <div className="schedule-entry-detail">
      <Link draggable={!!dragStart} onDragStart={event => dragStart?.(event, item, 'move')}
        to={issuePage(item.key)}><code>{item.key}</code> {item.title}</Link>
      <div className="schedule-entry-meta">
        <span className="schedule-status">{item.status}</span>
        {style === 'overdue' && <span className="schedule-overdue">{t('views.calendar.overdue')}</span>}
        {item.dueDate && <span>{item.startDate && item.startDate < item.dueDate
          ? t('views.calendar.range', {start: formatCalendarDay(item.startDate, locale), due: formatCalendarDay(item.dueDate, locale)})
          : formatCalendarDay(item.dueDate, locale)}</span>}
      </div>
    </div>
    {edit && <button type="button" className="icon-btn" aria-label={t('views.calendar.edit', {issue: item.key})}
      onClick={event => edit(item, event.currentTarget)}><Icon name="calendar" /></button>}
  </li>;
}

function DateEditor({item, busy, error, close, save}: {
  item: ScheduleEntry; busy: boolean; error?: string; close: () => void; save: (patch: ScheduleDatePatch) => void;
}) {
  const {t} = useText();
  const [invalid, setInvalid] = useState(false);
  return <SecurityDialog title={t('views.calendar.dates', {issue: item.key})} close={close} busy={busy}>
    <form className="schedule-date-editor stack" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const startDate = issueFormText(data, 'startDate') || null;
      const dueDate = issueFormText(data, 'dueDate') || null;
      if (startDate && dueDate && startDate > dueDate) {
        setInvalid(true);
        return;
      }
      setInvalid(false);
      const patch = {
        ...(startDate !== item.startDate && {startDate}),
        ...(dueDate !== item.dueDate && {dueDate}),
      };
      if (Object.keys(patch).length) save(patch);
      else close();
    }}>
      <DateInput label={t('issue-extras.startDate')} name="startDate" defaultValue={item.startDate ?? ''} autoFocus disabled={busy} />
      <DateInput label={t('issues.field.dueDate')} name="dueDate" defaultValue={item.dueDate ?? ''} disabled={busy} />
      {invalid && <p role="alert" className="notice error">{t('views.calendar.invalidOrder')}</p>}
      <Notice error={error} />
      <div className="schedule-toolbar-actions">
        <button className="btn primary" disabled={busy}>{t('workspace.save')}</button>
        <button type="button" className="btn" disabled={busy} onClick={close}>{t('issues.cancel')}</button>
      </div>
    </form>
  </SecurityDialog>;
}

function CalendarCreate({day, project, options, close, created}: {
  day: string; project: Project; options?: IssueOptions; close: () => void; created: (issue: IssueCreation) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [invalid, setInvalid] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const types = options?.types.filter(type => !type.subtask) ?? [];
  return <form className="schedule-create stack" ref={form} onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const title = issueFormText(data, 'title');
    const typeId = issueFormText(data, 'typeId') || undefined;
    const startDate = issueFormText(data, 'startDate') || undefined;
    const dueDate = issueFormText(data, 'dueDate');
    if (startDate && startDate > dueDate) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    void task.run(async () => {
      created(await createIssue(project.id, {title, typeId, dueDate, ...(startDate && {extensions: {startDate}})}));
    });
  }} onKeyDown={event => {
    if (event.key === 'Escape' && !task.busy) {
      event.stopPropagation();
      close();
    }
  }}>
    <Input name="title" label={t('issues.field.title')} autoFocus required maxLength={255} disabled={task.busy} />
    <div className="schedule-create-fields">
      {types.length > 0 && <Field label={t('issues.field.type')}>
        <select name="typeId" defaultValue={types.find(type => type.isDefault)?.id} disabled={task.busy}>
          {types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </Field>}
      <DateInput label={t('issue-extras.startDate')} name="startDate" disabled={task.busy} />
      <DateInput label={t('issues.field.dueDate')} name="dueDate" defaultValue={day} required disabled={task.busy} />
    </div>
    {invalid && <p role="alert" className="notice error">{t('views.calendar.invalidOrder')}</p>}
    <Notice error={task.error} />
    <div className="schedule-toolbar-actions">
      <button className="btn primary" disabled={task.busy}>{t('issues.create')}</button>
      <button type="button" className="text-btn" disabled={task.busy} onClick={() => {
        if (!form.current) return;
        const data = new FormData(form.current);
        const dueDate = issueFormText(data, 'dueDate') || day;
        const startDate = issueFormText(data, 'startDate');
        openIssueCreator({projectId: project.id, title: issueFormText(data, 'title'), created,
          submit: fields => createIssue(project.id, {
            ...fields,
            dueDate: fields.dueDate === undefined ? dueDate : fields.dueDate,
            ...(startDate && {extensions: {startDate, ...fields.extensions}}),
          }),
        });
      }}>{t('views.calendar.fullCreate')}</button>
      <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
    </div>
  </form>;
}
