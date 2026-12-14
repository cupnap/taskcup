import {localizedDateTimeFormat, createNumericDateFormat, createRegionalFormatters, regionalFormatsSchema, type AppLocale, type RegionalFormats} from '@taskcup/shared';
import {useMemo} from 'react';
import {useText} from '../i18n';
import {Field} from './components';

const weekDays = Array.from({length:7}, (_, day) => new Date(Date.UTC(2024, 0, 7 + day)));
const dateExample = new Date(Date.UTC(2026, 0, 31, 13, 45));

export function RegionalFormatsFields({value, onChange, previewLocale, previewZone}: {
  value: RegionalFormats;
  onChange: (value: RegionalFormats) => void;
  previewLocale?: AppLocale;
  previewZone?: string;
}) {
  const {t, locale, timeZone} = useText();
  const exampleLocale = previewLocale ?? locale;
  const exampleZone = previewZone ?? timeZone;
  const weekday = localizedDateTimeFormat(locale, {weekday:'long', timeZone:'UTC'});
  const localeDefault = t('admin-settings.formatLocale');
  const examples = useMemo(() => {
    const example = (format: RegionalFormats['dateFormat']) => createNumericDateFormat(exampleLocale, 'UTC', format).format(dateExample);
    return {iso:example('iso'), dmy:example('dmy'), mdy:example('mdy'), ymd:example('ymd')};
  }, [exampleLocale]);
  const preview = useMemo(() => createRegionalFormatters(exampleLocale, exampleZone, value).date(dateExample),
    [exampleLocale, exampleZone, value]);

  return <div className="regional-formats-grid">
    <Field label={t('admin-settings.dateFormat')}>
      <select value={value.dateFormat} onChange={event => {
        const format = regionalFormatsSchema.shape.dateFormat.safeParse(event.currentTarget.value);
        if (format.success) onChange({...value, dateFormat:format.data});
      }}>
        <option value="locale">{localeDefault}</option>
        <option value="iso">{t('admin-settings.dateIso', {sample:examples.iso})}</option>
        <option value="dmy">{examples.dmy}</option>
        <option value="mdy">{examples.mdy}</option>
        <option value="ymd">{examples.ymd}</option>
      </select>
    </Field>
    <Field label={t('admin-settings.hourCycle')}>
      <select value={value.hourCycle} onChange={event => {
        const format = regionalFormatsSchema.shape.hourCycle.safeParse(event.currentTarget.value);
        if (format.success) onChange({...value, hourCycle:format.data});
      }}>
        <option value="locale">{localeDefault}</option>
        <option value="h12">{t('admin-settings.hourCycle12')}</option>
        <option value="h23">{t('admin-settings.hourCycle24')}</option>
      </select>
    </Field>
    <Field label={t('admin-settings.firstDayOfWeek')}>
      <select value={value.firstDayOfWeek} onChange={event => {
        const raw = event.currentTarget.value;
        const format = regionalFormatsSchema.shape.firstDayOfWeek.safeParse(raw === 'locale' ? raw : Number(raw));
        if (format.success) onChange({...value, firstDayOfWeek:format.data});
      }}>
        <option value="locale">{localeDefault}</option>
        {weekDays.map((date, index) => <option key={index} value={index}>{weekday.format(date)}</option>)}
      </select>
    </Field>
    <p className="regional-formats-preview" aria-live="polite">
      <span className="muted">{t('admin-settings.formatPreview')}</span>{' '}<bdi>{preview}</bdi>
    </p>
  </div>;
}
