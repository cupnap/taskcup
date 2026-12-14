import {useState, type FormEvent} from 'react';
import {
  createWorklogSchema, deleteWorklogSchema, updateWorklogSchema, worklogSeconds,
  type Issue, type Worklog, type WorklogAdjustment, type WorklogSettings, type WorklogVisibility,
} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {calendarDay, CalendarInput, clockValue, ClockInput, instantAt, zonedDateTime} from '../../ui/DateTimeInput';
import {useResource, useTask} from '../../ui/hooks';
import {issueFormText, issuePath} from '../issues/api';
import {IssueDialog} from '../issues/common';
import {durationDraft, durationInput} from './presentation';

type Mode = 'add' | 'edit' | 'delete';
type VisibilityChoice = {target: WorklogVisibility; name: string};
type Adjustment = WorklogAdjustment['mode'];

const modes: readonly Adjustment[] = ['auto', 'leave', 'set', 'manual'];
const builtin = new Set(['admin', 'member', 'viewer']);
const visibilityKey = (value: WorklogVisibility | null) => value ? value.kind + ':' + value.id : '';

function RemainingAdjustment({mode, restricted}: {mode: Mode; restricted: boolean}) {
  const {t} = useText();
  const [choice, setChoice] = useState<Adjustment>('auto');
  const choices = mode === 'edit' ? modes.filter(item => item !== 'manual') : modes;
  return <>
    <Field label={t('worklog.adjustment')} hint={restricted && choice === 'auto' ? 'worklog.restrictedAuto' : undefined}>
      <select name="adjustment" value={choice} onChange={event => setChoice(event.target.value as Adjustment)}>
        {choices.map(item => <option key={item} value={item}>
          {t(item === 'manual' && mode === 'delete' ? 'worklog.adjustment.restore' : `worklog.adjustment.${item}`)}
        </option>)}
      </select>
    </Field>
    {(choice === 'set' || choice === 'manual') && <Input name="adjustmentAmount"
      label={t(choice === 'set' ? 'worklog.remainingEstimate' : 'worklog.adjustmentAmount')}
      hint="worklog.durationHint" maxLength={120} required />}
  </>;
}

function checkedDuration(value: string, settings: WorklogSettings, positive = false) {
  const seconds = worklogSeconds(durationInput(value), settings);
  if (seconds === null || !Number.isFinite(seconds) || (positive && seconds <= 0))
    throw new RequestError('INVALID_INPUT', 400);
  return seconds;
}

function adjustmentOf(form: FormData, settings: WorklogSettings): WorklogAdjustment {
  const mode = issueFormText(form, 'adjustment') as Adjustment;
  return mode === 'manual' || mode === 'set'
    ? {mode, seconds: checkedDuration(issueFormText(form, 'adjustmentAmount'), settings)}
    : {mode};
}

export function WorklogEditor({issue, mode, entry, settings, close, saved}: {
  issue: Issue; mode: Mode; entry?: Worklog; settings: WorklogSettings; close: (restoreFocus?: boolean) => void; saved: () => void;
}) {
  const {t, locale, lookup, timeZone: zone, date} = useText();
  const path = issuePath(issue.key) + '/worklogs';
  const options = useResource<VisibilityChoice[]>(mode === 'delete' ? null : path + '/visibility-options');
  const task = useTask();
  const [initial] = useState(() => zonedDateTime(entry?.startedAt ?? new Date().toISOString(), zone));
  const [visibility, setVisibility] = useState(visibilityKey(entry?.visibility ?? null));
  const title = t(mode === 'add' ? 'worklog.log' : mode === 'edit' ? 'worklog.editEntry' : 'worklog.deleteEntry');

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (task.busy) return;
    const form = new FormData(event.currentTarget);
    const dialog = event.currentTarget.closest('dialog');
    void task.run(async () => {
      const adjustment = adjustmentOf(form, settings);
      if (mode === 'delete' && entry) {
        await send(path + '/' + entry.id, 'DELETE', deleteWorklogSchema, {adjustment});
      } else {
        const day = calendarDay(form.get('startDay'), locale);
        const time = clockValue(form.get('startTime'), locale);
        const startedAt = entry && day === initial.day && time === initial.time ? entry.startedAt
          : day && time && instantAt(day, time, zone);
        if (!startedAt) throw new RequestError('INVALID_INPUT', 400);
        const seconds = checkedDuration(issueFormText(form, 'seconds'), settings, true);
        const target = options.data?.find(item => visibilityKey(item.target) === visibility)?.target ?? entry?.visibility;
        const data = {seconds, startedAt, comment: issueFormText(form, 'comment'), visibility: visibility ? target ?? null : null, adjustment};
        if (mode === 'edit' && entry) await send(path + '/' + entry.id, 'PATCH', updateWorklogSchema, data);
        else await send(path, 'POST', createWorklogSchema, data);
      }
      dialog?.close();
      close(mode !== 'delete');
      saved();
    });
  }

  const existingTarget = entry?.visibility;
  return <IssueDialog title={title} close={() => close()}>
    <form className="worklog-dialog-form stack" onSubmit={submit}>
      {mode === 'delete' && entry ? <p>{t('worklog.deletePrompt', {date: date(entry.startedAt)})}</p>
        : <>
          <Input label={t('worklog.timeSpent')} name="seconds" defaultValue={durationDraft(entry?.seconds, locale)}
            hint="worklog.durationHint" maxLength={120} required data-initial-focus />
          <div className="worklog-form-grid">
            <CalendarInput label={t('worklog.startedOn')} name="startDay" day={initial.day} />
            <ClockInput label={t('worklog.startedTime')} name="startTime" clock={initial.time} />
          </div>
          <Field label={t('worklog.description')}>
            <textarea name="comment" defaultValue={entry?.comment} rows={3} maxLength={20000} />
          </Field>
          <Field label={t('worklog.visibility')}>
            <select name="visibility" value={visibility} onChange={event => setVisibility(event.target.value)} disabled={!options.data}>
              <option value="">{t('worklog.allViewers')}</option>
              {existingTarget && !options.data?.some(item => visibilityKey(item.target) === visibilityKey(existingTarget)) &&
                <option value={visibilityKey(existingTarget)}>{t('worklog.restricted')}</option>}
              {options.data?.map(({target, name}) => <option key={visibilityKey(target)} value={visibilityKey(target)}>
                {t(target.kind === 'role' ? 'worklog.role' : 'worklog.group', {
                  name: target.kind === 'role' && builtin.has(target.id) ? lookup('worklog.role.' + target.id) ?? name : name,
                })}
              </option>)}
            </select>
          </Field>
          <Notice error={options.error} />
          {!options.data && !options.error && <Loading />}
        </>}
      <RemainingAdjustment mode={mode} restricted={Boolean(visibility)} />
      <Notice error={task.error} />
      <div className="button-row">
        <button className="btn" type="button" onClick={() => close()}>{t('issues.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy || (mode !== 'delete' && !options.data)}>
          {mode === 'edit' ? t('issues.save') : title}
        </button>
      </div>
    </form>
  </IssueDialog>;
}
