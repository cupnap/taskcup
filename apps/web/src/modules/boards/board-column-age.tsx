import { useSyncExternalStore } from 'react';
import { useText } from '../../i18n';

const dayMs = 86_400_000;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

export function columnAgeDays(enteredAt: string | null | undefined, now = new Date()): number | null {
  if (!enteredAt || !utcTimestamp.test(enteredAt) || enteredAt.startsWith('0000')) return null;
  const entered = new Date(enteredAt);
  if (!Number.isFinite(entered.getTime()) || !Number.isFinite(now.getTime()) ||
      entered.toISOString().slice(0, 10) !== enteredAt.slice(0, 10)) return null;
  return Math.max(0, Math.floor((now.getTime() - entered.getTime()) / dayMs));
}

let clock = Date.now();
let ticker: ReturnType<typeof setInterval> | undefined;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  if (ticker === undefined) {
    clock = Date.now();
    ticker = setInterval(() => {
      clock = Date.now();
      for (const notify of listeners) notify();
    }, 60_000);
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
}

export function BoardColumnAge({enteredAt}: {enteredAt?: string | null}) {
  const {t} = useText();
  const days = useSyncExternalStore(subscribe, () => columnAgeDays(enteredAt, new Date(clock)),
    () => columnAgeDays(enteredAt));
  if (days === null || !enteredAt) return null;
  return <time dateTime={enteredAt}>{t('boards.columnAge', {count: days})}</time>;
}
