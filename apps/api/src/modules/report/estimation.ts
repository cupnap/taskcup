import type { BoardEstimation, ReportUnit } from '@taskcup/shared';

export function reportEstimation(configured: BoardEstimation = {mode: 'storyPoints'}, requested?: ReportUnit) {
  const unit = requested ?? (configured.mode === 'storyPoints' ? 'points' : configured.mode === 'issueCount' ? 'issues' : 'board');
  const estimation: BoardEstimation = unit === 'points' ? {mode: 'storyPoints'} : unit === 'issues' ? {mode: 'issueCount'} : configured;
  const metric = estimation.mode === 'storyPoints' ? {} : {estimation: estimation.mode};
  return {unit, estimation, metric};
}

export function historicalEstimate(value: unknown, estimation: BoardEstimation) {
  if (estimation.mode === 'number' && typeof value === 'string') {
    try {
      const snapshot: unknown = JSON.parse(value);
      value = Array.isArray(snapshot) ? snapshot.find(entry => entry?.id === estimation.fieldId)?.value : null;
    } catch {
      return null;
    }
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function estimateField(estimation: BoardEstimation) {
  switch (estimation.mode) {
    case 'number': return 'customFields.' + estimation.fieldId;
    case 'originalEstimate': return 'originalEstimate';
    default: return 'storyPoints';
  }
}

export function estimateHistoryPredicate(estimation: BoardEstimation, bind: (value: unknown) => string, history: string) {
  const field = `${history}.field=${bind(estimateField(estimation))}`;
  if (estimation.mode !== 'number') return field;
  const id = bind(estimation.fieldId);
  return `(${field} OR (${history}.field='customFields'
    AND (strpos(${history}.old_value #>> '{}', ${id})>0 OR strpos(${history}.new_value #>> '{}', ${id})>0)))`;
}
