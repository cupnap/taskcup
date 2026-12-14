import {useId, useLayoutEffect, useRef, useState} from 'react';
import type {RegionalFormats} from '@taskcup/shared';
import {useText, type Locale} from '../i18n';
import {formatCalendarInput, parseCalendarInput, type DateFieldKind} from './calendar-value';
import {Field} from './components';
import {DateCalendar} from './DateCalendar';
import {Icon} from './icon';
import './styles/date-input.css';

type DateInputProps = {
  label: string;
  hint?: string;
  name?: string;
  kind?: DateFieldKind;
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  min?: string;
  max?: string;
  required?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
};

export function DateInput({label, hint, ...props}: DateInputProps) {
  return <Field label={label} hintText={hint}><DateControl {...props} /></Field>;
}

type Draft = {display: string; inputValue: string | undefined; locale: Locale; regionalFormats: RegionalFormats};

const calendarExamples = {date: '2026-11-22', datetime: '2026-11-22T21:30', time: '21:30'};

function DateControl({
  name, kind = 'date', value, defaultValue = '', onValueChange, min, max, required, disabled, autoFocus, id, 'aria-describedby': descriptionId,
}: Omit<DateInputProps, 'label' | 'hint'> & {id?: string; 'aria-describedby'?: string}) {
  const {locale, regionalFormats, t} = useText();
  const formatInput = (input: string) => formatCalendarInput(input, kind, locale, regionalFormats);
  const parseInput = (input: string) => parseCalendarInput(input, kind, locale, regionalFormats);
  const hintId = useId();
  const errorId = useId();
  const calendarId = useId();
  const picker = useRef<HTMLButtonElement>(null);
  const text = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [touched, setTouched] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => ({
    display: formatInput(value ?? defaultValue), inputValue: value, locale, regionalFormats,
  }));
  const standardFormat = (locale === 'ru' || locale === 'en') &&
    regionalFormats.dateFormat === 'locale' && regionalFormats.hourCycle === 'locale';
  const format = standardFormat ? t(`workspace.dateFormat.${kind}`) : formatInput(calendarExamples[kind]);
  const changed = draft.locale !== locale || draft.inputValue !== value ||
    draft.regionalFormats.dateFormat !== regionalFormats.dateFormat || draft.regionalFormats.hourCycle !== regionalFormats.hourCycle;
  const display = changed
    ? formatInput(value ?? parseCalendarInput(draft.display, kind, draft.locale, draft.regionalFormats) ?? '')
    : draft.display;
  if (changed) setDraft({display, inputValue: value, locale, regionalFormats});
  const normalized = parseInput(display);
  const outOfRange = normalized !== undefined && normalized !== '' &&
    ((min !== undefined && normalized < min) || (max !== undefined && normalized > max));
  const invalid = normalized === undefined || outOfRange || (required && !normalized);
  const showError = touched && invalid && !disabled;
  const error = normalized === '' && required ? t('workspace.dateRequired')
    : outOfRange ? t('workspace.dateRange') : t('workspace.dateInvalid', {format});

  useLayoutEffect(() => {
    text.current?.setCustomValidity(invalid ? error : '');
  }, [error, invalid]);

  function update(next: string) {
    const parsed = parseInput(next);
    const expected = value !== undefined && parsed !== undefined && onValueChange ? parsed : value;
    setDraft({display: next, inputValue: expected, locale, regionalFormats});
    if (parsed !== undefined) onValueChange?.(parsed);
  }
  function closePicker() {
    setOpen(false);
    picker.current?.focus();
  }
  function chooseDate(date: string) {
    const [, time = '00:00'] = normalized?.split('T') ?? [];
    const selected = kind === 'datetime' ? date + 'T' + time : date;
    update(formatInput(selected));
    closePicker();
  }

  return <>
    <div className="date-input">
      <input id={id} ref={text} type="text" value={display} placeholder={format} required={required} disabled={disabled}
        autoFocus={autoFocus} data-dialog-focus={autoFocus || undefined} data-initial-focus={autoFocus || undefined} autoComplete="off" spellCheck={false}
        dir={regionalFormats.dateFormat === 'iso' ? 'ltr' : 'auto'}
        aria-describedby={[descriptionId, hintId, showError && errorId].filter(Boolean).join(' ')} aria-invalid={showError || undefined}
        onChange={event => update(event.currentTarget.value)}
        onBlur={() => {
          setTouched(true);
          if (normalized) setDraft({display: formatInput(normalized), inputValue: value, locale, regionalFormats});
        }}
        onInvalid={() => setTouched(true)} />
      {kind !== 'time' && <button type="button" className="icon-btn" ref={picker} disabled={disabled}
        aria-label={t('workspace.openCalendar')} aria-haspopup="dialog" aria-expanded={open}
        aria-controls={open ? calendarId : undefined} onClick={() => setOpen(true)}><Icon name="calendar" /></button>}
      {!required && display !== '' && !disabled && <button type="button" className="icon-btn"
        aria-label={t(kind === 'time' ? 'workspace.clearTime' : 'workspace.clearDate')}
        onClick={() => {update(''); text.current?.focus();}}><Icon name="close" /></button>}
    </div>
    {name && <input type="hidden" name={name} value={normalized ?? ''} disabled={disabled} />}
    <span className="sr-only" id={hintId}>{format}</span>
    {showError && <small className="date-input-error" id={errorId}>{error}</small>}
    {open && <DateCalendar id={calendarId} value={normalized?.slice(0, 10) ?? ''}
      min={min?.slice(0, 10) ?? '0001-01-01'} max={max?.slice(0, 10) ?? '9999-12-31'}
      onSelect={chooseDate} onClose={closePicker} />}
  </>;
}
