import {useId, useLayoutEffect, useRef, useState, type KeyboardEvent} from 'react';
import {localizedDateTimeFormat, createNumericDateFormat} from '@taskcup/shared';
import {useText} from '../i18n';
import {dateValue} from './calendar-value';
import {Icon} from './icon';

function shiftDay(date: Date, shift: number) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + shift);
  return next;
}

function monthStart(date: Date) {
  return shiftDay(date, 1 - date.getUTCDate());
}

function shiftMonth(date: Date, shift: number) {
  const first = monthStart(date);
  first.setUTCMonth(first.getUTCMonth() + shift);
  const end = new Date(first);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return shiftDay(first, Math.min(date.getUTCDate(), end.getUTCDate()) - 1);
}

function weekday(date: Date, first: number) {
  return (date.getUTCDay() - first + 7) % 7;
}

export function DateCalendar({id, value, min, max, onSelect, onClose}: {
  id: string; value: string; min: string; max: string;
  onSelect: (value: string) => void; onClose: () => void;
}) {
  const {locale, timeZone, firstDayOfWeek: firstDay, direction, t} = useText();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  const focusDate = useRef(true);
  const dateToday = createNumericDateFormat('en', timeZone, 'iso').format(new Date());
  const [focus, setFocus] = useState(() => {
    const initial = value || dateToday;
    return new Date(initial < min ? min : initial > max ? max : initial);
  });
  const first = monthStart(focus);
  const start = shiftDay(first, -weekday(first, firstDay));
  const calendarMonth = focus.getUTCMonth();
  const selection = dateValue(focus);
  const calendar = {calendar: 'gregory', timeZone: 'UTC'} as const;
  const monthYear = localizedDateTimeFormat(locale, {month: 'long', year: 'numeric', ...calendar}).format(first);
  const monthDay = localizedDateTimeFormat(locale, {...calendar, day: 'numeric'});
  const dayName = localizedDateTimeFormat(locale, {weekday: 'short', ...calendar});
  const dayLabel = localizedDateTimeFormat(locale, {dateStyle: 'full', ...calendar});
  const rows = Array.from({length: 6}, (_, week) => Array.from({length: 7}, (_, col) => shiftDay(start, week * 7 + col)));
  const previousMonth = shiftMonth(focus, -1);
  const nextMonth = shiftMonth(focus, 1);

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  useLayoutEffect(() => {
    if (!focusDate.current) return;
    active.current?.focus();
    focusDate.current = false;
  }, [selection]);

  const yearInRange = (date: Date) => date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999;
  const enabled = (value: string) => value >= min && value <= max;
  function moveFocus(date: Date, keyboard: boolean) {
    if (!yearInRange(date) || dateValue(date) === selection) return;
    focusDate.current = keyboard;
    setFocus(date);
  }
  function navigate(event: KeyboardEvent<HTMLButtonElement>, date: Date) {
    const key = event.key;
    const day = weekday(date, firstDay);
    const step = direction === 'rtl' ? -1 : 1;
    const shifts: Record<string, number> = {
      ArrowLeft: -step, ArrowRight: step, ArrowUp: -7, ArrowDown: 7, Home: -day, End: 6 - day,
    };
    if (key === 'PageUp' || key === 'PageDown') {
      event.preventDefault();
      moveFocus(shiftMonth(date, (key === 'PageUp' ? -1 : 1) * (event.shiftKey ? 12 : 1)), true);
    } else if (Object.hasOwn(shifts, key)) {
      event.preventDefault();
      moveFocus(shiftDay(date, shifts[key]!), true);
    }
  }

  return (
    <dialog id={id} ref={dialog} className="date-calendar" aria-labelledby={titleId} dir={direction}
      onCancel={event => {event.preventDefault(); event.stopPropagation(); onClose();}}
      onClick={event => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}>
      <div className="date-calendar-body">
        <header>
          <h2 id={titleId}>{t('workspace.calendar')}</h2>
          <button className="icon-btn" type="button" aria-label={t('workspace.close')} onClick={onClose}><Icon name="close" /></button>
        </header>
        <div className="date-calendar-month">
          <button className="icon-btn date-calendar-previous" type="button" aria-label={t('workspace.previousMonth')}
            disabled={!yearInRange(previousMonth)} onClick={() => moveFocus(previousMonth, false)}><Icon name="chevron" /></button>
          <p aria-live="polite">{monthYear}</p>
          <button className="icon-btn" type="button" aria-label={t('workspace.nextMonth')}
            disabled={!yearInRange(nextMonth)} onClick={() => moveFocus(nextMonth, false)}><Icon name="chevron" /></button>
        </div>
        <table aria-label={monthYear}>
          <thead>
            <tr>{rows[0]!.map(day => <th scope="col" key={day.getUTCDay()}>{dayName.format(day)}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map(week => <tr key={week[0]!.valueOf()}>{week.map(day => {
              const key = yearInRange(day) ? dateValue(day) : '';
              const current = key === selection;
              const available = key !== '' && enabled(key);
              return <td key={day.valueOf()}>{key && (
                <button type="button" className="date-calendar-day" ref={current ? active : undefined} tabIndex={current ? 0 : -1}
                  aria-label={dayLabel.format(day)} aria-pressed={key === value} aria-current={key === dateToday ? 'date' : undefined}
                  aria-disabled={!available || undefined} data-outside={day.getUTCMonth() !== calendarMonth || undefined}
                  onKeyDown={event => navigate(event, day)} onClick={() => {if (available) onSelect(key);}}>
                  {monthDay.format(day)}
                </button>
              )}</td>;
            })}</tr>)}
          </tbody>
        </table>
      </div>
    </dialog>
  );
}
