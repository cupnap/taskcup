// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Sprint } from '@taskcup/shared';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { Language } from '../../i18n';
import { SprintInsights } from './sprint-insights';

const reports = vi.hoisted(() => ({
  forbidden: false, noHistory: false, calls: [] as (string | null)[],
  past: [6, 10],
}));
vi.mock('./api', () => ({
  boardPath: (id: string) => '/boards/' + id,
  useBoardResource: (path: string | null) => {
    reports.calls.push(path);
    if (!path) return {};
    if (reports.forbidden) return {error: 'FORBIDDEN'};
    if (path.includes('kind=sprint')) return {data: {
      kind: 'sprint', totals: {committed: path.includes('plan-') ? 10 : 12, completed: 5, incomplete: 7, removed: 3},
    }};
    if (path.includes('kind=velocity')) return {data: {kind: 'velocity', points: reports.noHistory ? [] :
      reports.past.map((completed, index) => ({
        sprintId: String(index), name: 'Sprint ' + (index + 1), committed: completed + 2, completed,
      })),
    }};
    return {data: {kind: 'burndown', unit: 'points', points: [
      {at: '2026-11-01T00:00:00Z', remaining: 12, ideal: 12},
      {at: '2026-11-02T00:00:00Z', remaining: 7, ideal: 6},
    ]}};
  },
  useBoardEpics: (boardId: string | null | undefined) => ({
    items: boardId ? [{id: 'e', key: 'ABC-1', title: 'Warehouse delivery', done: 3, total: 5}] : [],
    loaded: !!boardId, hasMore: false, busy: false, more: vi.fn(),
  }),
}));

const sprint: Sprint = {id: 'sprint-1', boardId: 'board-1', projectId: 'project-1', name: 'Unloading', goal: '',
  status: 'active', startDate: '2026-11-01', endDate: '2026-11-15', startedAt: '2026-11-01T00:00:00Z',
  completedAt: null, createdAt: '2026-10-01T00:00:00Z'};

describe('sprint insights', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(async () => {
    Object.assign(globalThis, {IS_REACT_ACT_ENVIRONMENT: true});
    reports.forbidden = false; reports.noHistory = false; reports.calls = []; reports.past = [6, 10];
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    await act(async () => {root.render(<Language value="ru"><SprintInsights boardId="board-1" sprint={sprint} revision={0} /></Language>);});
  });
  afterEach(async () => {await act(async () => {root.unmount();}); host.remove();});
  it('loads only on demand and displays progress, prior velocity, burndown and epic progress', async () => {
    expect(reports.calls.every((path) => path === null)).toBe(true);
    const button = host.querySelector('button')!;
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {button.click();});
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(host.textContent).toContain('12');
    expect(host.textContent).toContain('8');
    expect(host.textContent).toContain('Warehouse delivery');
    expect(host.querySelector('svg')).not.toBeNull();
    expect(reports.calls.some((path) => path?.includes('kind=sprint') && path.includes('sprint-1'))).toBe(true);
  });
  it('localizes the comparison and empty history in English', async () => {
    reports.noHistory = true;
    await act(async () => {root.render(<Language value="en"><SprintInsights boardId="board-1" sprint={sprint} revision={0} /></Language>);});
    await act(async () => {host.querySelector('button')!.click();});
    expect(host.textContent).toContain('Initial commitment');
    expect(host.textContent).toContain('No completed sprints to compare.');
    expect(host.querySelector('svg')?.getAttribute('aria-label')).toBe('Points burndown');
  });
  it.each([
    ['de', 'Sprint-Analyse', 'Keine abgeschlossenen Sprints zum Vergleich.'],
    ['ja', 'スプリント分析', '比較できる完了済みスプリントはありません。'],
    ['fa', 'تحلیل اسپرینت', 'اسپرینت کامل‌شده‌ای برای مقایسه وجود ندارد.'],
  ] as const)('shows the bundled sprint insights in %s', async (locale, title, noHistory) => {
    reports.noHistory = true;
    await act(async () => {
      root.render(<Language value={locale}><SprintInsights boardId="board-1" sprint={sprint} revision={0} /></Language>);
    });
    await act(async () => {await vi.dynamicImportSettled();});
    expect(host.querySelector('button')?.textContent).toBe(title);
    await act(async () => {host.querySelector('button')!.click();});
    expect(host.textContent).toContain(noHistory);
  });

  it('keeps the completed count before the total in right-to-left layouts', async () => {
    host.dir = 'rtl';
    await act(async () => {
      root.render(<Language value="fa"><SprintInsights boardId="board-1" sprint={sprint} revision={0} /></Language>);
    });
    await act(async () => {host.querySelector('button')!.click();});
    const format = new Intl.NumberFormat('fa');
    expect(host.querySelector('li bdi[dir="ltr"]')?.textContent).toBe(format.format(3) + ' / ' + format.format(5));
  });

  it('gives a clear empty state and respects report access errors', async () => {
    reports.noHistory = true;
    await act(async () => {host.querySelector('button')!.click();});
    expect(host.textContent).toContain('Нет завершённых спринтов');
    reports.forbidden = true;
    await act(async () => {root.render(<Language value="ru"><SprintInsights boardId="board-1" sprint={sprint} revision={1} /></Language>);});
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).not.toContain('12');
  });

  it('chooses a planned sprint and bases its target on the latest five completed sprints', async () => {
    reports.past = [47, 8, 8, 8, 8, 8];
    const first: Sprint = {...sprint, id: 'plan-first', name: 'Cargo receipt', status: 'planned', startedAt: null};
    const second: Sprint = {...first, id: 'plan-second', name: 'Warehouse update'};
    await act(async () => {
      root.render(<Language value="ru"><SprintInsights boardId="board-1" choices={{items: [first, second]}} revision={0} /></Language>);
      host.querySelector('button')!.click();
    });
    const picker = host.querySelector('select')!;
    expect(picker?.value).toBe(first.id);
    expect(host.querySelector('.sprint-insights-metrics dt')?.textContent).toBe('Запланировано');
    expect(host.querySelector('.sprint-insights-metrics dd')?.textContent).toBe('12');
    expect(host.textContent).toContain('8–8');
    expect(host.querySelector('svg')).toBeNull();
    await act(async () => {
      picker.value = second.id;
      picker.dispatchEvent(new Event('change', {bubbles: true}));
    });
    expect(reports.calls.some(path => path?.includes('kind=sprint') && path.includes(second.id))).toBe(true);
  });
});
