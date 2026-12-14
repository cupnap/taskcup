import {localizedDateTimeFormat, goalScheduleSchema, type GoalScheduleSettings} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Loading, Notice, Title} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {scheduleEndpoint} from './paths';

const projectDays = ['projectReminderDay','projectDigestDay'] as const;
const goalDays = ['goalReminderDay','goalDigestDay'] as const;

function ScheduleForm({settings, saved}: {settings: GoalScheduleSettings; saved: (settings: GoalScheduleSettings) => void}) {
  const {t, locale} = useText();
  const task = useTask();
  const weekday = localizedDateTimeFormat(locale, {timeZone:'UTC',weekday:'long'});
  const day = new Intl.NumberFormat(locale);
  const hour = new Intl.NumberFormat(locale,{minimumIntegerDigits:2});
  return <form className="goals-form" onSubmit={event => {
    event.preventDefault();
    if (task.busy) return;
    const form = new FormData(event.currentTarget);
    const input = {
      version: settings.version, enabled: form.has('enabled'), hour: Number(form.get('hour')),
      projectReminderDay: Number(form.get('projectReminderDay')), projectDigestDay: Number(form.get('projectDigestDay')),
      goalReminderDay: Number(form.get('goalReminderDay')), goalDigestDay: Number(form.get('goalDigestDay')),
      scoreMode: form.get('scoreMode'),
    };
    void task.run(async () => saved(await send<GoalScheduleSettings>(scheduleEndpoint,'PUT',goalScheduleSchema,input)), 'workspace.saved');
  }}>
    <label className="panel goals-controls">
      <input type="checkbox" name="enabled" defaultChecked={settings.enabled} />
      <span>{t('goals.scheduleEnabled')}</span>
    </label>
    <div className="goals-columns">
      <section className="panel goals-form">
        <h2>{t('goals.weeklySchedule')}</h2>
        {projectDays.map(field => <Field key={field} label={t(`goals.${field}`)}>
          <select name={field} defaultValue={settings[field]}>
            {Array.from({length:7},(_,index) => index + 1).map(value =>
              <option key={value} value={value}>{weekday.format(Date.UTC(2026,0,4+value))}</option>)}
          </select>
        </Field>)}
      </section>
      <section className="panel goals-form">
        <h2>{t('goals.monthlySchedule')}</h2>
        {goalDays.map(field => <Field key={field} label={t(`goals.${field}`)}>
          <select name={field} defaultValue={settings[field]}>
            {Array.from({length:31},(_,index) => index + 1).map(value =>
              <option key={value} value={value}>{day.format(value)}</option>)}
          </select>
        </Field>)}
      </section>
    </div>
    <Field label={t('goals.scheduleHour')} hint="goals.scheduleZone">
      <select name="hour" defaultValue={settings.hour}>
        {Array.from({length:24},(_,index) => index).map(value => <option key={value} value={value}>{hour.format(value)}</option>)}
      </select>
    </Field>
    <Field label={t('goals.scoringMode')}>
      <select name="scoreMode" defaultValue={settings.scoreMode}>
        <option value="simple">{t('goals.simpleStatus')}</option>
        <option value="score">{t('goals.statusAndScore')}</option>
      </select>
    </Field>
    <Notice {...task} />
    <div className="goals-controls"><button type="submit" className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>
  </form>;
}

export function GoalSchedulePage() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = !!user?.actions?.includes('goals.schedule.manage');
  const result = useResource<GoalScheduleSettings>(allowed ? scheduleEndpoint : null);
  if (!allowed) return <Notice error="FORBIDDEN" />;
  return <section className="goals-workspace">
    <Title title={t('goals.schedule')} />
    <Notice error={result.error} />
    {result.data ? <ScheduleForm settings={result.data} saved={result.refresh} /> : !result.error && <Loading />}
  </section>;
}
