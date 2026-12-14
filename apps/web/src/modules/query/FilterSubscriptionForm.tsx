import {useEffect, useId, useRef, useState} from 'react';
import {
  localizedDateTimeFormat,
  filterSubscriptionCreateSchema, filterSubscriptionRecipientSchema, filterSubscriptionScheduleSchema, filterSubscriptionUpdateSchema,
  type FilterSubscription, type FilterSubscriptionSchedule,
} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText, type Locale} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {ClockInput, clockValue} from '../../ui/DateTimeInput';
import {usePages, useTask} from '../../ui/hooks';
import {More} from '../issues/common';

const cadenceChoices = ['interval','daily','weekly','monthly','cron'] as const;
const zones = ['UTC',...(Intl.supportedValuesOf?.('timeZone') ?? [])];
export const subscriptionWeekdays = [2,3,4,5,6,7,1];
type Cadence = FilterSubscriptionSchedule['kind'];

export function subscriptionWeekday(day:number, locale:Locale, weekday:'short'|'long') {
  return localizedDateTimeFormat(locale,{weekday,timeZone:'UTC'}).format(new Date(Date.UTC(2024,0,day+6)));
}

function scheduleInput(data:FormData, kind:Cadence, locale:Locale, days:number[]) {
  const timeZone = data.get('timeZone');
  if (kind === 'interval') return {kind,minutes:Number(data.get('minutes')),timeZone};
  if (kind === 'cron') return {kind,expression:data.get('expression'),timeZone};
  const time = clockValue(data.get('time'),locale);
  if (!time) throw new RequestError('FILTER_SUBSCRIPTION_INVALID_TIME',400);
  if (kind === 'weekly') return {kind,time,timeZone,days:[...days].sort((a,b) => a-b)};
  if (kind === 'monthly') {
    const day = data.get('day');
    return {kind,time,timeZone,day:day === 'last' ? day : Number(day)};
  }
  return {kind,time,timeZone};
}

export function FilterSubscriptionForm({path, current, canGroup, close, saved}: {
  path:string;
  current?:FilterSubscription;
  canGroup:boolean;
  close:()=>void;
  saved:()=>void;
}) {
  const {t,locale,number} = useText();
  const {user} = useSession();
  const original = current?.schedule;
  const [cadence, setCadence] = useState<Cadence>(original?.kind ?? 'daily');
  const [recipient, setRecipient] = useState(current?.recipient.kind ?? 'personal');
  const currentGroupId = current?.recipient.kind === 'group' ? current.recipient.id : undefined;
  const [groupId, setGroupId] = useState(currentGroupId ?? '');
  const [days, setDays] = useState(original?.kind === 'weekly' ? original.days : [2]);
  const form = useRef<HTMLFormElement>(null);
  const zoneId = useId();
  const task = useTask();
  const groups = usePages<{id:string;name:string}>(canGroup && recipient === 'group' ? '/query/groups' : null);
  const unavailableGroup = currentGroupId && !groups.items.some(group => group.id === currentGroupId)
    ? {id:currentGroupId,name:current?.groupName ?? t('query.unavailableTarget')} : undefined;
  const zone = original?.timeZone ?? user?.timeZone ?? 'UTC';
  const time = original && 'time' in original ? original.time : '08:00';
  const canChooseRecipient = canGroup || current?.recipient.kind === 'group';
  const hasClock = cadence === 'daily' || cadence === 'weekly' || cadence === 'monthly';
  const groupAvailable = groups.items.some(group => group.id === groupId) || (groupId === currentGroupId && !!current?.groupName);
  const canSave = !task.busy && (recipient === 'personal' || canGroup && groupAvailable) && (cadence !== 'weekly' || days.length>0);

  useEffect(() => {
    form.current?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
  },[]);

  return <form ref={form} className="query-subscription-form" onSubmit={event => {
    event.preventDefault();
    if (!canSave) return;
    const data = new FormData(event.currentTarget);
    void task.run(async () => {
      const result = filterSubscriptionScheduleSchema.safeParse(scheduleInput(data,cadence,locale,days));
      if (!result.success) {
        const invalidZone = result.error.issues.some(issue => issue.path.includes('timeZone'));
        throw new RequestError(invalidZone ? 'FILTER_SUBSCRIPTION_INVALID_ZONE' : 'INVALID_INPUT',400);
      }
      const input = {
        recipient:recipient === 'group' ? {kind:recipient,id:groupId} : {kind:recipient},
        schedule:result.data,
        onlyWhenResults:data.has('onlyWhenResults'),
      };
      try {
        if (current) {
          const previous = filterSubscriptionScheduleSchema.parse(current.schedule);
          if (previous.kind === 'weekly') previous.days.sort((a,b) => a-b);
          const patch = {
            ...(JSON.stringify(filterSubscriptionRecipientSchema.parse(current.recipient)) !== JSON.stringify(input.recipient) && {recipient:input.recipient}),
            ...(JSON.stringify(previous) !== JSON.stringify(input.schedule) && {schedule:input.schedule}),
            ...(current.onlyWhenResults !== input.onlyWhenResults && {onlyWhenResults:input.onlyWhenResults}),
          };
          if (Object.keys(patch).length)
            await send(path+'/'+current.id,'PATCH',filterSubscriptionUpdateSchema,{...patch,version:current.version});
        } else {
          await send(path,'POST',filterSubscriptionCreateSchema,input);
        }
      } catch (error) {
        if (error instanceof RequestError && error.code === 'INVALID_INPUT' && cadence === 'cron')
          throw new RequestError('FILTER_SUBSCRIPTION_INVALID_CRON',400);
        throw error;
      }
      saved();
    });
  }}>
    {canChooseRecipient && <Field label={t('query.subscriptionRecipient')}>
      <select data-initial-focus value={recipient} onChange={event => setRecipient(event.target.value === 'group' ? 'group' : 'personal')}>
        <option value="personal">{t('query.subscriptionPersonal')}</option>
        <option value="group" disabled={!canGroup}>{t('query.group')}</option>
      </select>
    </Field>}
    {canGroup && recipient === 'group' && <div className="query-subscription-group">
      <Field label={t('query.subscriptionGroup')} hint={groupId && !groupAvailable
        ? 'query.subscriptionGroupUnavailable'
        : groups.loaded && !groups.items.length ? 'query.subscriptionNoGroups' : 'query.subscriptionGroupResults'}>
        <select required value={groupId} onChange={event => setGroupId(event.target.value)}>
          <option value="">{t('query.select')}</option>
          {unavailableGroup && <option key={unavailableGroup.id} value={unavailableGroup.id}>{unavailableGroup.name}</option>}
          {groups.items.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
        </select>
      </Field>
      {!groups.loaded && !groups.error && <Loading />}
      <Notice error={groups.error} />
      {groups.hasMore && <More more={groups.more} busy={groups.busy} />}
    </div>}
    {recipient === 'group' && !canGroup && <p className="query-muted">{t('query.subscriptionGroupForbidden')}</p>}
    <Field label={t('query.subscriptionFrequency')}>
      <select data-initial-focus={canChooseRecipient ? undefined : true} value={cadence}
        onChange={event => setCadence(event.target.value as Cadence)}>
        {cadenceChoices.map(kind => <option key={kind} value={kind}>{t(`query.subscriptionCadence.${kind}`)}</option>)}
      </select>
    </Field>
    {cadence === 'weekly' && <fieldset className="query-subscription-days">
      <legend>{t('query.subscriptionDays')}</legend>
      <div>
        {subscriptionWeekdays.map(day => <label key={day}>
          <input type="checkbox" checked={days.includes(day)} aria-label={subscriptionWeekday(day,locale,'long')}
            onChange={event => setDays(currentDays => event.target.checked
              ? [...currentDays,day] : currentDays.filter(entry => entry !== day))} />
          <span>{subscriptionWeekday(day,locale,'short')}</span>
        </label>)}
      </div>
    </fieldset>}
    {cadence === 'monthly' && <Field label={t('query.subscriptionMonthDay')}>
      <select name="day" defaultValue={original?.kind === 'monthly' ? original.day : 1}>
        {Array.from({length:31},(_,index) => index+1).map(day => <option key={day} value={day}>{number(day)}</option>)}
        <option value="last">{t('query.subscriptionLastDay')}</option>
      </select>
    </Field>}
    {cadence === 'cron' && <Input dir="ltr" label={t('query.subscriptionCron')} name="expression" required maxLength={128}
      hint="query.subscriptionCronHelp" defaultValue={original?.kind === 'cron' ? original.expression : '0 0 8 ? * MON-FRI'} />}
    <div className="query-subscription-time-fields">
      {cadence === 'interval' && <Input label={t('query.subscriptionMinutes')} name="minutes" type="number" min={1} max={1440}
        defaultValue={original?.kind === 'interval' ? original.minutes : 60} required />}
      {hasClock && <ClockInput name="time" label={t('query.subscriptionTime')} clock={time} />}
      <Input dir="ltr" label={t('identity.timeZone')} name="timeZone" list={zoneId} defaultValue={zone} maxLength={100} required />
      <datalist id={zoneId}>
        {zones.map(value => <option value={value} key={value} />)}
      </datalist>
    </div>
    <label className="query-subscription-switch">
      <input type="checkbox" name="onlyWhenResults" defaultChecked={current?.onlyWhenResults ?? true} />
      {t('query.subscriptionOnlyResults')}
    </label>
    <Notice error={task.error} />
    <div className="query-save-actions">
      <button type="button" className="btn" onClick={close}>{t('workspace.cancel')}</button>
      <button type="submit" className="btn primary" disabled={!canSave}>
        {t(current ? 'query.saveChanges' : 'query.subscriptionCreate')}
      </button>
    </div>
  </form>;
}
