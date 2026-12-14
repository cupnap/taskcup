import {useRef, useState, type ReactNode} from 'react';
import type {IssueOptions, IssueSearchResult} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input, Notice} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {personLabel} from '../../ui/identity';
import {useIssueMembers} from '../issues/api';
import {IssuePicker, More} from '../issues/common';
import {formatTimelineDate, type TimelineScale} from './calendar';
import './timeline.css';

const scales = [
  ['weeks', 'timeline.scaleWeeks'],
  ['months', 'timeline.scaleMonths'],
  ['quarters', 'timeline.scaleQuarters'],
] as const;

export function TimelinePeriod({start, end, shift, focusToday}: {
  start: string; end: string; shift: (direction: -1 | 1) => void; focusToday: () => void;
}) {
  const {t, locale} = useText();
  return <div className="timeline-period">
    <button className="btn timeline-icon-button timeline-back" type="button" title={t('timeline.previousPeriod')}
      aria-label={t('timeline.previousPeriod')} onClick={() => shift(-1)}><Icon name="chevron" /></button>
    <button className="btn" type="button" onClick={focusToday}>{t('timeline.timelineToday')}</button>
    <button className="btn timeline-icon-button" type="button" title={t('timeline.nextPeriod')}
      aria-label={t('timeline.nextPeriod')} onClick={() => shift(1)}><Icon name="chevron" /></button>
    <span className="timeline-range">{t('timeline.periodRange', {start: formatTimelineDate(start, locale), end: formatTimelineDate(end, locale)})}</span>
  </div>;
}

export function TimelineScaleControl({scale, change}: {scale: TimelineScale; change: (scale: TimelineScale) => void}) {
  const {t} = useText();
  return <div className="timeline-scale" role="group" aria-label={t('timeline.timelineScale')}>
    {scales.map(([value, name]) => <button key={value} className="btn" type="button" aria-pressed={scale === value}
      onClick={() => change(value)}>{t(name)}</button>)}
  </div>;
}

export type TimelineFilters = {
  statusId: string;
  epic: IssueSearchResult | null;
  assigneeId: string;
  label: string;
  completed: boolean;
};
export const defaultFilters: TimelineFilters = {
  statusId: '', epic: null, assigneeId: '', label: '', completed: true,
};
type ViewSettings = {
  showDependencies: boolean;
  showProgress: boolean;
  showSprintLanes: boolean;
  showReleases: boolean;
  scheduleBySprint?: boolean;
  hierarchyLevel?: number;
};
export const defaultView: ViewSettings = {
  showDependencies: true, showProgress: true, showSprintLanes: true, showReleases: true,
};

export function TimelineFilterPanel({projectId, filter, change, options}: {
  projectId: string; filter: TimelineFilters; change: (filter: TimelineFilters) => void; options?: IssueOptions;
}) {
  const {t} = useText();
  const people = useIssueMembers(projectId);
  const [pickEpic, setPickEpic] = useState(false);
  const epicFilter = useRef<HTMLDivElement>(null);
  return <div className="timeline-filters">
    <Field label={t('issues.field.status')}>
      <select value={filter.statusId} onChange={event => change({...filter, statusId: event.target.value})}>
        <option value="">{t('issues.anyStatus')}</option>
        {options?.statuses.map(status => <option key={status.id} value={status.id}>{status.name}</option>)}
      </select>
    </Field>
    <div className="timeline-epic-filter" ref={epicFilter}>
      {pickEpic || filter.epic
        ? <IssuePicker projectId={projectId} hierarchyLevel={1} label={t('timeline.filterEpic')} value={filter.epic}
            onChange={epic => {setPickEpic(!epic); change({...filter, epic});}} />
        : <div className="field">
          <span>{t('timeline.filterEpic')}</span>
          <button className="btn" type="button" onClick={() => {
            setPickEpic(true);
            requestAnimationFrame(() => epicFilter.current?.querySelector('input')?.focus());
          }}>{t('timeline.allEpics')}</button>
        </div>}
    </div>
    <div className="timeline-person-filter">
      <Field label={t('timeline.filterPerson')}>
        <select value={filter.assigneeId} onChange={event => change({...filter, assigneeId: event.target.value})}>
          <option value="">{t('issues.anyAssignee')}</option>
          <option value="unassigned">{t('issues.unassigned')}</option>
        {filter.assigneeId && filter.assigneeId !== 'unassigned' && !people.items.some(person => person.userId === filter.assigneeId) &&
          <option value={filter.assigneeId}>{t('timeline.selectedAssignee')}</option>}
          {people.items.map(person => <option key={person.userId} value={person.userId}>{personLabel(person,t)}</option>)}
        </select>
      </Field>
      {people.hasMore && <More busy={people.busy} more={people.more} />}
      {people.error !== 'FORBIDDEN' && <Notice error={people.error} />}
    </div>
    <Input type="search" label={t('timeline.filterLabel')} placeholder={t('timeline.filterLabelPlaceholder')}
      maxLength={64} value={filter.label} onChange={event => change({...filter, label: event.target.value})} />
    <label className="timeline-check"><input type="checkbox" checked={filter.completed}
      onChange={event => change({...filter, completed: event.target.checked})} />{t('timeline.showCompleted')}</label>
    <button type="button" className="text-btn" onClick={() => {setPickEpic(false); change(defaultFilters);}}>
      {t('timeline.resetFilters')}
    </button>
  </div>;
}

export function TimelineViewMenu({view, change, sprintsAllowed, scheduleAllowed, scheduleBySprint, levels, level}: {
  view: ViewSettings; change: (view: ViewSettings) => void; sprintsAllowed: boolean;
  scheduleAllowed: boolean; scheduleBySprint: boolean; levels: ReadonlyMap<number, string>; level: number;
}) {
  const {t} = useText();
  const options = [
    ['showDependencies', 'timeline.viewDependencies'],
    ['showProgress', 'timeline.viewProgress'],
    ...(sprintsAllowed ? [['showSprintLanes', 'timeline.viewSprints']] as const : []),
    ['showReleases', 'timeline.viewReleases'],
  ] as const;
  return <TimelineMenu label={t('timeline.viewSettings')} icon="settings">
    {levels.size > 1 && <Field label={t('timeline.topLevel')}>
      <select value={level} onChange={event => change({...view, hierarchyLevel: Number(event.target.value)})}>
        {[...levels].sort(([a], [b]) => b - a).map(([value, name]) =>
          <option key={value} value={value}>{name}</option>)}
      </select>
    </Field>}
    {options.map(([option, label]) => <label key={option} className="timeline-check">
      <input type="checkbox" checked={view[option]} onChange={event => change({...view, [option]: event.target.checked})} />
      {t(label)}
    </label>)}
    {scheduleAllowed && <label className="timeline-check">
      <input type="checkbox" checked={scheduleBySprint}
        onChange={event => change({...view, scheduleBySprint: event.target.checked})} />
      {t('timeline.useSprintDates')}
    </label>}
  </TimelineMenu>;
}

export function TimelineMenu({label, icon, children}: {label: string; icon: 'settings' | 'download'; children: ReactNode}) {
  return <details className="timeline-menu" onKeyDown={event => {
    if (event.key === 'Escape' && event.currentTarget.open) {
      event.stopPropagation();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }
  }}>
    <summary className="btn"><Icon name={icon} />{label}<Icon name="down" /></summary>
    <div className="timeline-menu-content">{children}</div>
  </details>;
}
