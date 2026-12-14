import {useId, useState, type ReactNode} from 'react';
import {localizedDateTimeFormat, boardDetailTabs, boardFieldIds, type Board, type BoardCalendar, type BoardFieldId,
  type BoardPresentation, type BoardSwimlanes, type CustomFieldDefinition} from '@taskcup/shared';
import {useText} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {Field, Input, Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {projectPath, useIssueMembers, useIssueOptions} from '../issues/api';
import {QueryEditor} from '../query/QueryEditor';
import {boardFieldMessage} from './card-presentation';
import './board-presentation-settings.css';

type Settings = {value: BoardPresentation; change: (next: Partial<BoardPresentation>) => void};
type Choice = {id: string; name: string};
type ColorSettings = NonNullable<BoardPresentation['colors']>;
const defaultCardColor = '#145b49';
const colorModes = ['none', 'type', 'priority', 'assignee', 'query'] as const;
const estimationModes = ['storyPoints', 'originalEstimate', 'issueCount', 'number'] as const;
const calendarDefault: BoardCalendar = {timeZone: 'UTC', weekdays: [1, 2, 3, 4, 5], holidays: []};

function Section({label, open, children}: {label: string; open?: boolean; children: ReactNode}) {
  return <details className="board-settings-section board-presentation-section" open={open}>
    <summary>{label}</summary>
    <div className="board-presentation-body">{children}</div>
  </details>;
}

function RowActions({index, size, shift, remove}: {
  index: number; size: number; shift: (distance: -1 | 1) => void; remove: () => void;
}) {
  const {t} = useText();
  return <div className="board-presentation-row-actions">
    <button type="button" className="icon-btn board-settings-up" disabled={index === 0}
      aria-label={t('boards.reorderEarlier')} onClick={() => shift(-1)}><Icon name="down" /></button>
    <button type="button" className="icon-btn" disabled={index === size - 1}
      aria-label={t('boards.reorderLater')} onClick={() => shift(1)}><Icon name="down" /></button>
    <button type="button" className="icon-btn" aria-label={t('boards.removePresentationRow')} onClick={remove}><Icon name="close" /></button>
  </div>;
}

function reordered<T>(items: T[], index: number, delta: -1 | 1) {
  const next = [...items];
  [next[index], next[index + delta]] = [next[index + delta]!, next[index]!];
  return next;
}

export function BoardLaneSettings({value, change, run}: Settings & {run: () => void}) {
  const {t} = useText();
  const lanes = value.lanes ?? [];
  return <Section label={t('boards.laneRules')} open>
    <p className="muted">{t('boards.firstMatch')}</p>
    <ol className="board-presentation-list">{lanes.map((lane, index) => <li key={index} className="board-presentation-rule">
      <Input label={t('boards.laneName')} value={lane.name} maxLength={120} required
        onChange={event => change({lanes: lanes.map((item, position) => position === index ? {...item, name: event.target.value} : item)})} />
      <RowActions index={index} size={lanes.length} shift={delta => change({lanes: reordered(lanes, index, delta)})}
        remove={() => change({lanes: lanes.filter((_, position) => position !== index)})} />
      <QueryEditor value={lane.q} required maxLength={8192} run={run}
        change={q => change({lanes: lanes.map((item, position) => position === index ? {...item, q} : item)})} />
    </li>)}</ol>
    <button type="button" className="btn" disabled={lanes.length >= 10}
      onClick={() => change({lanes: [...lanes, {name: '', q: ''}]})}><Icon name="plus" />{t('boards.addLane')}</button>
  </Section>;
}

function ColorSettingsEditor({board, value, change, run}: Settings & {board: Board; run: () => void}) {
  const {t} = useText();
  const color = value.colors ?? {mode: 'none'};
  const [stored, setStored] = useState<Partial<Record<ColorSettings['mode'], ColorSettings>>>({});
  const projectId = board.projectId ?? board.statuses.find(status => status.projectId)?.projectId;
  const options = useIssueOptions(color.mode === 'type' || color.mode === 'priority' ? projectId : undefined);
  const people = useIssueMembers(color.mode === 'assignee' ? projectId : undefined);
  const choices: Choice[] = color.mode === 'type' ? options.data?.types ?? []
    : color.mode === 'priority' ? options.data?.priorities ?? [] : [
      {id: 'unassigned', name: t('boards.viewUnassigned')}, ...people.items.map(person => ({id: person.userId, name: person.name})),
    ];
  function select(mode: ColorSettings['mode']) {
    setStored(previous => ({...previous, [color.mode]: color}));
    change({colors: stored[mode] ?? (mode === 'none' ? {mode} : mode === 'query' ? {mode, rules: []} : {mode, values: []})});
  }
  return <Section label={t('boards.cardColors')}>
    <Field label={t('boards.colorMode')}><select value={color.mode}
      onChange={event => select(event.target.value as ColorSettings['mode'])}>
      {colorModes.map(mode => <option key={mode} value={mode}>{t(`boards.colorMode.${mode}`)}</option>)}
    </select></Field>
    {color.mode === 'query' && <>
      <p className="muted">{t('boards.firstMatch')}</p>
      <ol className="board-presentation-list">{color.rules.map((rule, index) => <li key={index} className="board-presentation-rule">
        <Input type="color" label={t('boards.color')} value={rule.color}
          onChange={event => change({colors: {...color, rules: color.rules.map((current, position) =>
            position === index ? {...current, color: event.target.value} : current)}})} />
        <RowActions index={index} size={color.rules.length} shift={delta => change({colors: {...color, rules: reordered(color.rules, index, delta)}})}
          remove={() => change({colors: {...color, rules: color.rules.filter((_, position) => position !== index)}})} />
        <QueryEditor value={rule.q} required maxLength={8192} run={run}
          change={q => change({colors: {...color, rules: color.rules.map((current, position) => position === index ? {...current, q} : current)}})} />
      </li>)}</ol>
      <button className="btn" type="button" disabled={color.rules.length >= 10}
        onClick={() => change({colors: {...color, rules: [...color.rules, {q: '', color: defaultCardColor}]}})}>
        <Icon name="plus" />{t('boards.addColor')}
      </button>
    </>}
    {color.mode !== 'none' && color.mode !== 'query' && <>
      <ol className="board-presentation-list">{color.values.map((rule, index) => <li key={index} className="board-presentation-color">
        <Field label={t('boards.colorEntity')}><select value={rule.id} onChange={event => change({
          colors: {...color, values: color.values.map((item, position) => position === index ? {...item, id: event.target.value} : item)},
        })}>
          {!choices.some(({id}) => id === rule.id) && <option value={rule.id}>{t('boards.boardFieldUnavailable')}</option>}
          {choices.map(({id, name}) => <option key={id} value={id} disabled={id !== rule.id && color.values.some(item => item.id === id)}>{name}</option>)}
        </select></Field>
        <Input type="color" label={t('boards.color')} value={rule.color}
          onChange={event => change({colors: {...color, values: color.values.map((item, position) =>
            position === index ? {...item, color: event.target.value} : item)}})} />
        <button type="button" className="icon-btn" aria-label={t('boards.removePresentationRow')}
          onClick={() => change({colors: {...color, values: color.values.filter((_, position) => position !== index)}})}><Icon name="close" /></button>
      </li>)}</ol>
      <button className="btn" type="button" disabled={color.values.length >= 100 || choices.every(choice => color.values.some(({id}) => id === choice.id))}
        onClick={() => {
          const choice = choices.find(candidate => !color.values.some(({id}) => id === candidate.id));
          if (choice) change({colors: {...color, values: [...color.values, {id: choice.id, color: defaultCardColor}]}});
        }}><Icon name="plus" />{t('boards.addColor')}</button>
      {color.mode === 'assignee' && people.hasMore && <button type="button" className="text-btn" onClick={people.more}>{t('workspace.more')}</button>}
      <Notice error={people.error ?? options.error} />
    </>}
  </Section>;
}

function FieldChoices({label, values, limit, choices, change}: {
  label: string; values: BoardFieldId[]; limit: number; choices: Choice[]; change: (fields: BoardFieldId[]) => void;
}) {
  const {t, number} = useText();
  return <fieldset className="board-presentation-fieldset">
    <legend>{label}</legend>
    {Array.from({length: Math.min(limit, values.length + 1)}, (_, index) => {
      const value = values[index] ?? '';
      return <Field key={index} label={t('boards.cardLayoutField', {position: number(index + 1)})}>
        <select value={value} onChange={event => {
          const next = [...values];
          if (event.target.value) next[index] = event.target.value;
          else next.splice(index, 1);
          change(next);
        }}>
          <option value="">{t('boards.noPresentationField')}</option>
          {value && !choices.some(({id}) => id === value) && <option value={value}>{t('boards.boardFieldUnavailable')}</option>}
          {choices.map(({id, name}) => <option key={id} value={id} disabled={id !== value && values.includes(id)}>{name}</option>)}
        </select>
      </Field>;
    })}
  </fieldset>;
}

function CalendarSettings({value, change}: Settings) {
  const {t, locale} = useText();
  const calendar = value.calendar;
  const [holiday, setHoliday] = useState('');
  const id = useId();
  const dayName = localizedDateTimeFormat(locale, {weekday: 'short', timeZone: 'UTC'});
  const holidayName = localizedDateTimeFormat(locale, {dateStyle: 'medium', timeZone: 'UTC'});
  const zones = Intl.supportedValuesOf('timeZone');
  return <Section label={t('boards.workingDays')}>
    <label className="board-presentation-check">
      <input type="checkbox" checked={!!calendar}
        onChange={event => change({calendar: event.target.checked ? calendarDefault : null})} />
      {t('boards.workingDaysEnabled')}
    </label>
    {calendar && <>
      <Input dir="ltr" label={t('boards.boardTimeZone')} list={id} value={calendar.timeZone} maxLength={100} required
        onChange={event => change({calendar: {...calendar, timeZone: event.target.value}})} />
      <datalist id={id}>{['UTC', ...zones].map(zone => <option key={zone} value={zone} />)}</datalist>
      <fieldset className="board-presentation-fieldset board-presentation-weekdays">
        <legend>{t('boards.weekdays')}</legend>
        {Array.from({length: 7}, (_, index) => index + 1).map(day => {
          const checked = calendar.weekdays.includes(day);
          return <label key={day} className="board-presentation-check">
            <input type="checkbox" checked={checked} disabled={checked && calendar.weekdays.length === 1}
              onChange={() => change({calendar: {...calendar, weekdays: checked ? calendar.weekdays.filter(value => value !== day)
                : [...calendar.weekdays, day].sort((a, b) => a - b)}})} />
            {dayName.format(new Date(Date.UTC(2024, 0, day)))}
          </label>;
        })}
      </fieldset>
      <fieldset className="board-presentation-fieldset">
        <legend>{t('boards.holidays')}</legend>
        <div className="board-presentation-holiday">
          <DateInput label={t('boards.holiday')} value={holiday} onValueChange={setHoliday} />
          <button type="button" className="btn" disabled={!holiday || calendar.holidays.includes(holiday) || calendar.holidays.length >= 366}
            onClick={() => {change({calendar: {...calendar, holidays: [...calendar.holidays, holiday].sort()}}); setHoliday('');}}>
            <Icon name="plus" />{t('boards.addHoliday')}
          </button>
        </div>
        {calendar.holidays.length > 0 && <ul className="board-presentation-list board-presentation-holidays">
          {calendar.holidays.map(date => <li key={date}>
            <time dateTime={date}>{holidayName.format(new Date(date))}</time>
            <button className="icon-btn" type="button" aria-label={t('boards.removePresentationRow')}
              onClick={() => change({calendar: {...calendar, holidays: calendar.holidays.filter(day => day !== date)}})}><Icon name="close" /></button>
          </li>)}
        </ul>}
      </fieldset>
    </>}
  </Section>;
}

export function BoardPresentationSettings({board, swimlanes, value, change, run}: Settings & {
  board: Board; swimlanes: BoardSwimlanes; run: () => void;
}) {
  const {t} = useText();
  const fields = usePages<CustomFieldDefinition>(board.projectId ? projectPath(board.projectId) + '/custom-fields' : null);
  const choices: Choice[] = [...boardFieldIds.flatMap(id => {
    const label = boardFieldMessage(id);
    return label ? [{id, name: t(label)}] : [];
  }), ...fields.items];
  const numeric = fields.items.filter(({kind}) => kind === 'number');
  const cardLayout = value.cardLayout ?? {board: [], backlog: []};
  const detail = value.detail;
  const estimate = value.estimation ?? {mode: 'storyPoints'};
  return <>
    {swimlanes === 'query' && <BoardLaneSettings value={value} change={change} run={run} />}
    <ColorSettingsEditor board={board} value={value} change={change} run={run} />
    <Section label={t('boards.cardLayout')}>
      <FieldChoices label={t('boards.cardLayoutBoard')} values={cardLayout.board} limit={3} choices={choices}
        change={board => change({cardLayout: {...cardLayout, board}})} />
      <FieldChoices label={t('boards.cardLayoutBacklog')} values={cardLayout.backlog} limit={3} choices={choices}
        change={backlog => change({cardLayout: {...cardLayout, backlog}})} />
      {fields.hasMore && <button className="text-btn" type="button" onClick={fields.more}>{t('workspace.more')}</button>}
      <Notice error={fields.error} />
    </Section>
    <Section label={t('boards.detailSettings')}>
      <label className="board-presentation-check"><input type="checkbox" checked={!!detail}
        onChange={event => change({detail: event.target.checked ? {fields: ['status', 'assignee'], tabs: [...boardDetailTabs]} : null})} />
        {t(board.kind === 'business' ? 'boards.detailCustomizeBusiness' : 'boards.detailEnabled')}
      </label>
      {detail && <>
        <FieldChoices label={t('boards.detailFields')} values={detail.fields} limit={20} choices={choices}
          change={fields => change({detail: {...detail, fields}})} />
        <fieldset className="board-presentation-fieldset">
          <legend>{t('boards.detailTabs')}</legend>
          {boardDetailTabs.map(tab => <label key={tab} className="board-presentation-check">
            <input type="checkbox" checked={detail.tabs.includes(tab)}
              onChange={() => change({detail: {...detail, tabs: boardDetailTabs.filter(value => value === tab ? !detail.tabs.includes(tab) : detail.tabs.includes(value))}})} />
            {t(`boards.detailTabs.${tab}`)}
          </label>)}
        </fieldset>
      </>}
    </Section>
    <CalendarSettings value={value} change={change} />
    <Section label={t('boards.estimateSetting')}>
      <Field label={t('boards.estimateSetting')}><select value={estimate.mode} onChange={event => {
        const mode = event.target.value as typeof estimationModes[number];
        change({estimation: mode === 'number' ? {mode, fieldId: numeric[0]?.id ?? ''} : {mode}});
      }}>
        {estimationModes.map(mode => <option key={mode} value={mode} disabled={mode === 'number' && !numeric.length && estimate.mode !== 'number'}>
          {t(`boards.estimateSetting.${mode}`)}
        </option>)}
      </select></Field>
      {estimate.mode === 'number' && <Field label={t('boards.estimateSetting.number')}><select value={estimate.fieldId} required
        onChange={event => change({estimation: {...estimate, fieldId: event.target.value}})}>
        {!numeric.some(({id}) => id === estimate.fieldId) && <option value={estimate.fieldId}>{t('boards.boardFieldUnavailable')}</option>}
        {numeric.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
      </select></Field>}
    </Section>
    {board.kind === 'kanban' && <Section label={t('boards.releaseFilter')}>
      <Field label={t('boards.releasedIssues')}><select value={value.hideReleased == null ? 'legacy' : value.hideReleased ? 'hide' : 'show'}
        onChange={event => change({hideReleased: event.target.value === 'legacy' ? null : event.target.value === 'hide'})}>
        <option value="legacy">{t('boards.hideReleasedLegacy')}</option>
        <option value="hide">{t('boards.hideReleased')}</option>
        <option value="show">{t('boards.showReleased')}</option>
      </select></Field>
      <div>
        <p>{t('boards.releaseQuery')}</p>
        <QueryEditor value={value.kanbanSubFilter ?? ''} maxLength={8192} run={run}
          change={query => change({kanbanSubFilter: query.trim() ? query : null})} />
      </div>
    </Section>}
  </>;
}
