import {formatWorklogDuration, worklogFieldsSchema, type WorklogSettings} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useResource} from '../../ui/hooks';
import {asciiDigits} from '../../ui/number-input';

export const settingsEndpoint = '/worklog/settings';
export const useWorklogSettings = (enabled = true) => useResource<WorklogSettings>(enabled ? settingsEndpoint : null);
export function issueTimeFields(extensions: unknown) {
  const fields = worklogFieldsSchema.safeParse(extensions ?? {});
  return fields.success ? fields.data : {};
}

const unitAliases: Record<string, string> = {н: 'w', д: 'd', ч: 'h', м: 'm'};

export function durationInput(text: string) {
  return asciiDigits(text.trim().toLowerCase()).replace(/[٫,]/g, '.').replace(/[ндчм]/g, letter => unitAliases[letter]!);
}

function shortDurationParts(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = seconds % 3600 / 60;
  const parts: Array<readonly ['hour' | 'minute', number]> = [];
  if (hours) parts.push(['hour', hours]);
  if (!hours || minutes) parts.push(['minute', minutes]);
  return parts;
}

export function durationDraft(seconds: number | null | undefined, locale: string) {
  if (seconds == null) return '';
  const number = new Intl.NumberFormat(locale, {maximumFractionDigits: 6, useGrouping: false});
  // Drafts use the same unit characters accepted by the worklog input syntax.
  return shortDurationParts(seconds).map(([unit, value]) => number.format(value) + unit[0]).join(' ');
}

export function formatShortDuration(seconds: number, locale: string) {
  return shortDurationParts(seconds).map(([unit, value]) => new Intl.NumberFormat(locale, {
    style: 'unit', unit, unitDisplay: 'narrow', maximumFractionDigits: 6, useGrouping: false,
  }).format(value)).join(' ');
}

export function useWorklogDuration(settings?: WorklogSettings) {
  const {t, locale} = useText();
  return (seconds: number | null | undefined) =>
    settings && seconds != null ? formatWorklogDuration(seconds, settings, locale) : t('worklog.nothing');
}
