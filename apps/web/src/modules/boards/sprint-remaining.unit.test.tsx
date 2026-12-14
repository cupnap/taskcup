import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Sprint } from '@taskcup/shared';
import { Language } from '../../i18n';
import { SprintRemaining, sprintDaysRemaining } from './sprint-remaining';

const sprint: Sprint = {
  id: 'sprint-1', boardId: 'board-1', projectId: 'project-1', name: 'Unloading', goal: '',
  status: 'active', startDate: '2026-03-20', endDate: '2026-03-30',
  startedAt: '2026-03-20T00:00:00Z', completedAt: null, createdAt: '2026-03-01T00:00:00Z',
};

describe('remaining sprint calendar days', () => {
  it('uses the user time zone and calendar days across daylight saving', () => {
    const now = new Date('2026-03-28T23:30:00Z');
    expect(sprintDaysRemaining(sprint.endDate, 'Europe/Athens', now)).toBe(1);
    expect(sprintDaysRemaining(sprint.endDate, 'America/New_York', now)).toBe(2);
    expect(sprintDaysRemaining('2026-03-28', 'Europe/Athens', now)).toBe(-1);
  });
  it('returns no value for missing and malformed dates', () => {
    expect(sprintDaysRemaining(null, 'UTC')).toBeNull();
    expect(sprintDaysRemaining('2026-02-30', 'UTC')).toBeNull();
    expect(sprintDaysRemaining('broken', 'UTC')).toBeNull();
  });
  it('formats the end date in Russian and English and hides inactive sprints', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-28T12:00:00Z'));
    try {
      expect(renderToStaticMarkup(<SprintRemaining sprint={sprint} timeZone="UTC" />)).toContain('через 2 дня');
      expect(renderToStaticMarkup(<Language value="en"><SprintRemaining sprint={sprint} timeZone="UTC" /></Language>)).toContain('in 2 days');
      expect(renderToStaticMarkup(<SprintRemaining sprint={{...sprint, status: 'completed'}} timeZone="UTC" />)).toBe('');
    } finally { vi.useRealTimers(); }
  });
});
