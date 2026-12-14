import {formatWorklogDuration, type BoardEstimation, type BoardIssue} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useWorklogSettings} from '../worklog/presentation';

export function useBoardEstimateMode(mode: BoardEstimation['mode'] = 'storyPoints') {
  const {locale, t} = useText();
  const {data: settings} = useWorklogSettings(mode === 'originalEstimate');
  const label = t(`boards.estimateSetting.${mode}`);
  const number = new Intl.NumberFormat(locale, {maximumFractionDigits: 3});
  const hours = new Intl.NumberFormat(locale, {maximumFractionDigits: 2, style: 'unit', unit: 'hour', unitDisplay: 'narrow'});
  const format = (value: number) => mode === 'originalEstimate'
    ? settings ? formatWorklogDuration(value, settings, locale) : hours.format(value / 3600)
    : number.format(value);
  return {label, format, formatSummary: (value: number) => [label, format(value)].join(' · ')};
}

export function useBoardEstimate(estimation?: BoardEstimation) {
  const mode = estimation?.mode ?? 'storyPoints';
  return {
    ...useBoardEstimateMode(mode),
    read: (issue: BoardIssue) => mode === 'storyPoints' ? issue.storyPoints : issue.estimate ?? null,
    total: (entry: {points: number; estimate?: number}) => mode === 'storyPoints' ? entry.points : entry.estimate ?? 0,
  };
}
