import {worklogSettingsSchema, worklogUnitSchema, type WorklogSettings} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {asciiDigits} from '../../ui/number-input';
import {settingsEndpoint, useWorklogSettings} from './presentation';

export function WorklogSettingsPage() {
  const {t} = useText();
  const {user} = useSession();
  if (!user?.actions?.includes('worklog.settings.manage')) return <Notice error="FORBIDDEN" />;
  return <>
    <Title title={t('worklog.title')} />
    <Settings />
  </>;
}

function Settings() {
  const {t, locale} = useText();
  const {data, error} = useWorklogSettings();
  const task = useTask();
  const decimalFormat = new Intl.NumberFormat(locale, {maximumSignificantDigits: 17, useGrouping: false});
  if (error) return <Notice error={error} />;
  if (!data) return <Loading />;
  return <form className="worklog-settings stack" onSubmit={event => {
    event.preventDefault();
    if (task.busy) return;
    const fields = new FormData(event.currentTarget);
    const decimal = (key: string) => {
      const input = fields.get(key);
      const normalized = typeof input === 'string' ? asciiDigits(input.trim()).replace(/[٫,]/g, '.') : '';
      return /^\d+(?:\.\d+)?$/.test(normalized) ? Number(normalized) : Number.NaN;
    };
    const settings = {
      enabled: fields.has('enabled'), hoursPerDay: decimal('hoursPerDay'), daysPerWeek: decimal('daysPerWeek'),
      defaultUnit: fields.get('defaultUnit'), format: fields.get('format'),
    };
    void task.run(async () => {await send<WorklogSettings>(settingsEndpoint, 'PUT', worklogSettingsSchema, settings);}, 'workspace.saved');
  }}>
    <label className="worklog-checkbox panel">
      <input type="checkbox" name="enabled" defaultChecked={data.enabled} />{t('worklog.enabled')}
    </label>
    <div className="worklog-form-grid">
      <section className="panel stack">
        <h2>{t('worklog.units')}</h2>
        <Input label={t('worklog.hoursPerDay')} name="hoursPerDay" inputMode="decimal" required defaultValue={decimalFormat.format(data.hoursPerDay)} />
        <Input label={t('worklog.daysPerWeek')} name="daysPerWeek" inputMode="decimal" required defaultValue={decimalFormat.format(data.daysPerWeek)} />
      </section>
      <section className="panel stack">
        <h2>{t('worklog.display')}</h2>
        <Field label={t('worklog.format')}>
          <select name="format" defaultValue={data.format}>
            {worklogSettingsSchema.shape.format.options.map(format => <option key={format} value={format}>
              {t(`worklog.format.${format}`)}
            </option>)}
          </select>
        </Field>
        <Field label={t('worklog.defaultUnit')} hint="worklog.defaultUnitHint">
          <select name="defaultUnit" defaultValue={data.defaultUnit}>
            {worklogUnitSchema.options.map(unit => <option key={unit} value={unit}>{t(`worklog.unit.${unit}`)}</option>)}
          </select>
        </Field>
      </section>
    </div>
    <Notice {...task} />
    <div className="button-row"><button type="submit" className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>
  </form>;
}
