import { taskcupNumber, dateTimeCheck, observabilityLogLevelSchema, type ObservabilityLogAnalysis, type ObservabilityLogPattern } from '@taskcup/shared';
import { z } from 'zod';
import type { DiagnosticLog } from '../../core/diagnostics/logging';

const archiveLog = observabilityLogLevelSchema.strip().extend({
  timestamp:z.string().check(dateTimeCheck),
  status:taskcupNumber().int().min(100).max(599).optional(),
  durationMs:taskcupNumber().nonnegative().optional(),
});

function recognize(log: DiagnosticLog): ObservabilityLogPattern | null {
  if (log.databaseFailure) return log.databaseFailure;
  if (log.status === 503) return 'serviceUnavailable';
  if (log.status !== undefined && log.status >= 500) return 'serverError';
  if (log.level === 'error') return 'error';
  if (log.level === 'warn') return 'warning';
  return null;
}

export function logReport(logs: readonly DiagnosticLog[], component?: DiagnosticLog['component']) {
  const entries = [];
  const groups = new Map<string,ObservabilityLogAnalysis['patterns'][number]>();
  for (const log of logs.slice(-250)) {
    if (component && log.component !== component) continue;
    // Bundle records carry only a closed set of fields and fault signatures.
    const safe = archiveLog.safeParse(log);
    if (!safe.success) continue;
    const pattern = recognize(log);
    entries.push({...safe.data,pattern});
    if (!pattern) continue;
    const key = log.component+'/'+pattern;
    const previous = groups.get(key);
    if (previous) {
      previous.count++;
      if (previous.lastSeenAt < log.timestamp) previous.lastSeenAt = log.timestamp;
    } else {
      groups.set(key,{component:log.component,pattern,count:1,lastSeenAt:log.timestamp});
    }
  }
  return {
    entries,
    summary:{inspected:entries.length,patterns:[...groups.values()].sort((a,b)=>b.count-a.count || b.lastSeenAt.localeCompare(a.lastSeenAt))},
  };
}
