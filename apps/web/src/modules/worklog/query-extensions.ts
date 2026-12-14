import type {SearchColumnExtension} from '../query/extensions';

const durationFields = [
  'originalEstimate', 'remainingEstimate', 'timeSpent',
  'aggregateOriginalEstimate', 'aggregateRemainingEstimate', 'aggregateTimeSpent',
] as const;

export default [
  ...durationFields.map((id): SearchColumnExtension => ({id, label: `worklog.${id}`, format: 'duration'})),
  {id: 'workRatio', label: 'worklog.workRatio', format: 'percent'},
  {id: 'worklogAuthor', label: 'worklog.worklogAuthor'},
  {id: 'worklogDate', label: 'worklog.worklogDate', date: 'time'},
  {id: 'worklogComment', label: 'worklog.worklogComment'},
] satisfies SearchColumnExtension[];
