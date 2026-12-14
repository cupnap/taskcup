import {indexingLanguages, queryCursorRestartMessage, supportedLocales, type Actor} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {QueryCalendarSettings} from './dates';
import {queryCalendar, queryIndexingLanguage, queryLanguage, queryWeekStart} from './errors';
import {sortBoundary} from './sort-boundary';

export function searchCursor(q: string, requester: Actor, reader: Actor,
  {usesTextIndex, calendarSettings, order}: {
    usesTextIndex: boolean; calendarSettings: QueryCalendarSettings; order: Parameters<typeof sortBoundary>[2];
  }, resultProjectId?: string,
) {
  const identity = [
    'tql', q, requester.id, requester.sessionId,
    reader.id, reader.sessionId, reader.readProjectId, reader.anonymous, reader.guest,
    ...(resultProjectId ? [resultProjectId] : []),
  ];
  const base = JSON.stringify(identity);
  const locale = queryLanguage();
  const active = queryIndexingLanguage();
  function* previousContexts(expired: boolean) {
    // The unversioned full-text context cannot prove which dictionary
    // produced its boundary.
    if (expired === usesTextIndex) yield base;
    for (const dictionary of indexingLanguages) {
      if (expired !== (usesTextIndex && dictionary !== active)) continue;
      for (const priorLocale of [...supportedLocales, undefined])
        yield JSON.stringify([...identity, priorLocale, dictionary]);
    }
  }
  const revision = usesTextIndex || calendarSettings.zone || calendarSettings.weekStart
    ? JSON.stringify([
      usesTextIndex ? active : null,
      calendarSettings.zone ? queryCalendar()?.zone : null,
      calendarSettings.weekStart ? queryWeekStart() : null,
    ])
    : undefined;
  return {
    cursorContext: revision === undefined ? base : JSON.stringify([...identity, 'regional']),
    cursorFallback: {
      compatible: () => previousContexts(false), expired: () => previousContexts(true), revision,
      boundary: sortBoundary(base, revision, order),
      restart: () => new ApiError(400, 'TQL_CURSOR_RESTART', queryCursorRestartMessage(locale)),
    },
  };
}
