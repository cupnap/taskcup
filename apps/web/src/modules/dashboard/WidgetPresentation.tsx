import {localizedDateTimeFormat} from '@taskcup/shared';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { DashboardWidgetData } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';

export type Row = DashboardWidgetData['rows'][number];
export const countOf = (value: Row[string] | undefined) => typeof value === 'number' ? value : 0;
export const textOf = (value: Row[string] | undefined) => typeof value === 'string' ? value : null;

export function useCalendar() {
  const { locale } = useText();
  const { user } = useSession();
  const date = localizedDateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' });
  const short = localizedDateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const timestamp = localizedDateTimeFormat(locale, {
    dateStyle: 'medium', timeStyle: 'short', timeZone: user?.timeZone ?? 'UTC',
  });
  return {
    day: (value: string) => date.format(new Date(value)),
    shortDay: (value: string) => short.format(new Date(value)),
    timestamp: (value: string) => timestamp.format(new Date(value)),
  };
}

export function TableScroll({label,children}: {label:string; children:ReactNode}) {
  const {t} = useText();
  const region = useRef<HTMLDivElement>(null);
  const hintId = useId();
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const element = region.current!;
    const measure = () => setOverflow(element.scrollWidth > element.clientWidth + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    measure();
    return () => observer.disconnect();
  }, []);
  return (
    <div>
      {overflow && <p className="dashboard-scroll-hint" id={hintId}><span aria-hidden="true" /> {t('dashboard.scrollTable')}</p>}
      <div ref={region} className="dashboard-scroll" tabIndex={0} role="region" aria-label={label}
        aria-describedby={overflow ? hintId : undefined}>{children}</div>
    </div>
  );
}

export function DataTable({ label, headings, rows }: { label: string; headings: string[]; rows: ReactNode[][] }) {
  return (
    <TableScroll label={label}>
      <table className="dashboard-table" aria-label={label}>
        <thead><tr>{headings.map((heading, index) => <th key={index} scope="col">{heading}</th>)}</tr></thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>{row.map((cell, position) => <td key={position}>{cell}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}
