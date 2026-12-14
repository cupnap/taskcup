import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Language } from '../../i18n';
import { BoardColumnAge, columnAgeDays } from './board-column-age';

describe('time spent in board column', () => {
  const now = new Date('2026-11-29T10:00:00Z');
  it('counts full elapsed days and protects against clock skew', () => {
    expect(columnAgeDays('2026-11-28T10:00:01.000Z', now)).toBe(0);
    expect(columnAgeDays('2026-11-28T10:00:00.000Z', now)).toBe(1);
    expect(columnAgeDays('2026-11-24T09:59:59.000Z', now)).toBe(5);
    expect(columnAgeDays('2026-11-29T10:00:01.000Z', now)).toBe(0);
  });
  it('omits absent or invalid timestamps', () => {
    expect(columnAgeDays(null, now)).toBeNull();
    expect(columnAgeDays('2026-02-30T12:00:00.000Z', now)).toBeNull();
    expect(columnAgeDays('broken', now)).toBeNull();
    expect(columnAgeDays('2026-11-28', now)).toBeNull();
  });
  it('displays a localized and accessible indicator', () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      expect(renderToStaticMarkup(<BoardColumnAge enteredAt="2026-11-27T10:00:00.000Z" />)).toContain('В колонке: 2 дня');
      expect(renderToStaticMarkup(<Language value="en"><BoardColumnAge enteredAt="2026-11-28T10:00:00.000Z" /></Language>))
        .toContain('In column: 1 day');
      expect(renderToStaticMarkup(<BoardColumnAge />)).toBe('');
    } finally { vi.useRealTimers(); }
  });
});
