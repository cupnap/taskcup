import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse, Locator, Page} from '@playwright/test';
import type {Board, Issue, Project, Sprint} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';

async function body<T>(result: APIResponse, status: number): Promise<T> {
  const text = await result.text();
  expect(result.status(), text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function capture(page: Page, view: string, anchor: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 1000});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await anchor.scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      await saveEvidenceScreenshot(page, `${view}-ru-${width}-${theme}.png`, {animations: 'disabled'});
    }
  }
}

test('boards, backlog and reports display the configured time estimate and working calendar', async ({page, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);
  await body(await request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}}), 200);
  const project = await body<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('CAL'), name: 'Контроль температурного режима'},
  }), 201);
  const board = await body<Board>(await request.post('/api/projects/' + project.id + '/boards', {
    headers, data: {name: 'Приёмка термоконтейнеров', kind: 'scrum'},
  }), 201);
  const path = '/api/boards/' + board.id;
  const date = (fromToday: number) => new Date(Date.now() + fromToday * 86_400_000).toISOString().slice(0, 10);
  const {name, version, columns, swimlanes} = board;
  const configured = await body<Board>(await request.patch(path, {headers, data: {
    name, version, columns, swimlanes,
    presentation: {estimation: {mode: 'originalEstimate'},
      calendar: {timeZone: 'Europe/Athens', weekdays: [1, 2, 3, 4, 5], holidays: [date(3)]}},
  }}), 200);
  const sprint = await body<Sprint>(await request.post(path + '/sprints', {
    headers, data: {name: 'Приёмка партии на северном складе', startDate: date(-1), endDate: date(6)},
  }), 201);
  const issue = await body<Issue>(await request.post('/api/projects/' + project.id + '/issues', {headers, data: {
    title: 'Проверить датчики охлаждения', extensions: {storyPoints: 13, originalEstimate: '3h'},
  }}), 201);
  await body(await request.post(path + '/move', {
    headers, data: {version: configured.version, issueIds: [issue.id], sprintId: sprint.id},
  }), 200);
  await body(await request.post(path + '/sprints/' + sprint.id + '/start', {headers}), 200);

  await page.goto('/boards/' + board.id);
  const insights = page.getByRole('button', {name: 'Аналитика спринта'});
  await insights.click();
  const chart = page.getByRole('heading', {name: /^Сгорание по оценке · Первоначальная оценка времени$/});
  await expect(chart).toBeVisible();
  await expect(page.locator('.sprint-insights-metrics dd').first()).toHaveText(/3.*ч/);
  await capture(page, 'working-calendar-insights', chart);

  await page.goto('/projects/' + project.id + '/boards?view=backlog&board=' + board.id);
  const item = page.locator('.backlog-row').filter({hasText: issue.title});
  await expect(item.locator('.backlog-card-points')).toHaveText(/3.*ч/);
  await capture(page, 'time-estimates-backlog', item);

  await page.goto('/projects/' + project.id + '/reports?board=' + board.id + '&sprint=' + sprint.id);
  const report = page.getByRole('region', {name: 'Диаграмма сгорания', exact: true});
  await expect(report.getByRole('img')).toBeVisible();
  await capture(page, 'working-calendar-report', report.getByRole('img'));
});
