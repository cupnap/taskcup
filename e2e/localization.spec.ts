import {saveEvidenceScreenshot} from './screenshots';
import type {APIResponse} from '@playwright/test';
import type {Board, Issue, Project} from '../packages/shared/src';
import {captureScreen} from './screen-audit';
import {expect, projectKey, signIn, test} from './fixtures';

const workspace = {ru: 'Рабочее пространство', en: 'Workspace', de: 'Arbeitsbereich', id: 'Ruang kerja', fa: 'فضای کاری'} as const;
const labels = {
  ru: {index: 'Язык полнотекстового индекса', fields: 'Названия системных полей'},
  en: {index: 'Full-text indexing language', fields: 'System field labels'},
  de: {index: 'Sprache der Volltextindizierung', fields: 'Bezeichnungen der Systemfelder'},
  id: {index: 'Bahasa pengindeksan teks lengkap', fields: 'Label bidang sistem'},
  fa: {index: 'زبان نمایه‌سازی متن کامل', fields: 'برچسب فیلدهای سیستمی'},
} as const;

async function payload<T>(response: APIResponse, status: number): Promise<T> {
  const body = await response.text();
  expect(response.status(), body).toBe(status);
  return JSON.parse(body) as T;
}

test('regional screens render desktop and mobile in Russian, English, German, Indonesian and Persian', async ({page, baseURL, administrator}) => {
  test.setTimeout(240_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('REG'), name: 'Портовая логистика'},
  }), 201);
  const root = '/projects/' + project.id;
  const board = await payload<Board>(await page.request.post('/api' + root + '/boards', {
    headers, data: {name: 'Example Harbour', kind: 'kanban'},
  }), 201);
  const issue = await payload<Issue>(await page.request.post('/api' + root + '/issues', {
    headers, data: {title: 'Проверить пломбы на складе', description: 'Контроль северных ворот.'},
  }), 201);
  const navigation = page.locator('.nav-heading').first();
  for (const language of ['ru', 'en', 'de', 'id', 'fa'] as const) {
    await payload(await page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language, theme: 'system'},
    }), 200);
    await page.goto('/admin/localization');
    await expect(page.locator('.regional-formats-grid')).toBeVisible();
    await expect(page.getByLabel(labels[language].index)).toBeVisible();
    await expect(page.getByRole('heading', {name: labels[language].fields})).toBeVisible();
    await expect(navigation).toHaveText(workspace[language]);
    await expect(page.locator('html')).toHaveAttribute('dir', language === 'fa' ? 'rtl' : 'ltr');
    if (language === 'fa') {
      await expect(navigation).toHaveCSS('font-family', /Noto Sans Arabic Variable/);
      expect(await navigation.evaluate(async element => {
        const faces = await document.fonts.load('600 14px "Noto Sans Arabic Variable"', element.textContent ?? '');
        return faces.some(face => face.status === 'loaded');
      })).toBe(true);
    }
    await captureScreen(page, 'localization', 'admin-localization', undefined, undefined, language);
    await page.goto('/profile');
    await expect(page.locator('.profile-regional-formats')).toBeVisible();
    await expect(navigation).toHaveText(workspace[language]);
    await captureScreen(page, 'localization', 'profile', undefined, undefined, language);
    await page.goto(root + '/boards?board=' + board.id);
    await expect(page.locator('.board-card[aria-label="' + issue.key + '"]')).toBeVisible();
    await expect(navigation).toHaveText(workspace[language]);
    if (language === 'fa') await expect(page.getByRole('button', {name: 'تمام‌صفحه'})).toBeVisible();
    await captureScreen(page, 'localization', 'board', undefined, undefined, language);
    await page.goto('/browse/' + issue.key);
    await expect(page.getByRole('heading', {name: issue.title})).toBeVisible();
    await expect(navigation).toHaveText(workspace[language]);
    await captureScreen(page, 'localization', 'issue', undefined, undefined, language);
  }
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(navigation).toHaveCSS('letter-spacing', 'normal');
  await saveEvidenceScreenshot(navigation, 'localization/zoom-fa.png');
});

test('long regional choices and German issue details fit desktop and mobile', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('LNG'), name: 'Портовая логистика'},
  }), 201);
  const issue = await payload<Issue>(await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data: {title: 'Проверить пломбы на складе'},
  }), 201);

  for (const language of ['de', 'pl'] as const) {
    await payload(await page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language, theme: 'system'},
    }), 200);
    for (const [url, screen] of [['/profile', 'profile'], ['/admin/localization', 'admin-localization']] as const) {
      await page.goto(url);
      const settings = page.locator('.regional-formats-grid');
      await expect(settings.locator('select')).toHaveCount(3);
      const choices = page.locator(screen === 'profile'
        ? '.regional-formats-grid select, select[name="theme"]' : '.regional-formats-grid select');
      async function expectChoicesFit() {
        await page.evaluate(() => document.fonts.ready);
        const clipped = await choices.evaluateAll(elements => {
          const context = document.createElement('canvas').getContext('2d')!;
          return elements.flatMap(element => {
            const select = element as HTMLSelectElement;
            const style = getComputedStyle(select);
            context.font = style.fontSize + ' ' + style.fontFamily;
            const arrowWidth = 19;
            const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - arrowWidth;
            return Array.from(select.options, option => option.label)
              .filter(text => context.measureText(text).width > available);
          });
        });
        expect.soft(clipped, screen + ' at viewport width ' + page.viewportSize()?.width).toEqual([]);
      }
      await page.setViewportSize({width: 605, height: 844});
      await expectChoicesFit();
      await captureScreen(page, 'round2-web', screen, undefined, expectChoicesFit, language);
    }

    await page.goto('/browse/' + issue.key);
    await expect(page.getByRole('heading', {name: issue.title})).toBeVisible();
    await captureScreen(page, 'round2-web', 'issue', undefined, async () => {
      if (language !== 'de') return;
      for (const label of ['Fälligkeitsdatum', 'Lösungsversionen']) {
        const term = page.locator('.issue-detail-row dt').filter({hasText: new RegExp('^' + label + '$')});
        await expect(term).toBeVisible();
        const lines = await term.evaluate(element => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return range.getClientRects().length;
        });
        expect.soft(lines, label + ' at viewport width ' + page.viewportSize()?.width).toBe(1);
      }
    }, language);
  }
});

test('long issue-list filter labels leave room for the arrow and remain keyboard accessible', async ({page, baseURL, administrator}) => {
  test.setTimeout(90_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('FLT'), name: 'Портовая логистика'},
  }), 201);
  const root = '/projects/' + project.id + '/issues';
  const title = 'Проверить пломбы до следующей разгрузки';
  await payload<Issue>(await page.request.post('/api' + root, {headers, data: {title}}), 201);

  const filters = {
    fr: {group: 'Filtres', status: 'État', assignee: 'Personne assignée', all: 'Toutes les personnes assignées'},
    pl: {group: 'Filtry', status: 'Status', assignee: 'Osoba przypisana', all: 'Wszystkie osoby przypisane'},
  } as const;
  for (const language of ['fr', 'pl'] as const) {
    await payload(await page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language, theme: 'system'},
    }), 200);
    await page.goto(root);
    const labels = filters[language];
    const group = page.getByRole('group', {name: labels.group, exact: true});
    const status = group.getByRole('combobox', {name: labels.status, exact: true});
    const assignee = group.getByRole('combobox', {name: labels.assignee, exact: true});
    await expect(assignee.locator('option:checked')).toHaveText(labels.all);
    await expect(page.getByRole('button', {name: title, exact: true})).toBeVisible();
    await captureScreen(page, 'round3-web', 'issue-list-filters', undefined, async () => {
      if (page.viewportSize()?.width !== 390) return;
      const layout = await assignee.evaluate((select: HTMLSelectElement) => {
        const label = select.closest('label')!;
        const style = getComputedStyle(select);
        const arrow = getComputedStyle(label, '::after');
        const box = select.getBoundingClientRect();
        const textEdge = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingInlineEnd);
        const arrowWidth = parseFloat(arrow.width) + parseFloat(arrow.borderLeftWidth) + parseFloat(arrow.borderRightWidth);
        const arrowHeight = parseFloat(arrow.height) + parseFloat(arrow.borderTopWidth) + parseFloat(arrow.borderBottomWidth);
        const transform = new DOMMatrixReadOnly(arrow.transform === 'none' ? undefined : arrow.transform);
        const arrowRight = label.getBoundingClientRect().right - parseFloat(arrow.insetInlineEnd);
        // The layout box excludes the part of the rotated arrow that extends to its left.
        const arrowLeft = arrowRight - arrowWidth / 2 -
          (Math.abs(transform.a) * arrowWidth + Math.abs(transform.c) * arrowHeight) / 2;
        return {appearance: style.appearance, overflow: style.textOverflow, clearance: arrowLeft - textEdge};
      });
      expect(layout.appearance, language + ' has a separately positioned arrow').toBe('none');
      expect(layout.overflow, language + ' clips long text at its content edge').toBe('ellipsis');
      expect(layout.clearance, language + ' text ends before the arrow').toBeGreaterThanOrEqual(1);
    }, language);

    await page.setViewportSize({width: 390, height: 844});
    await group.getByRole('searchbox').focus();
    await page.keyboard.press('Tab');
    await expect(status).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(assignee).toBeFocused();
    await expect(assignee).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('ArrowDown');
    await expect(assignee).toHaveValue('unassigned');
    await expect(page).toHaveURL(/[?&]assigneeId=unassigned(?:&|$)/);
  }
});

test('Persian query layers, table corners and workflow geometry follow their own directions', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await payload(await page.request.patch('/api/profile', {headers, data: {language: 'fa'}}), 200);
  const project = await payload<Project>(await page.request.post('/api/projects', {
    headers, data: {key: projectKey('RTL'), name: 'برنامه تحویل'},
  }), 201);
  const root = '/projects/' + project.id;
  const issue = await payload<Issue>(await page.request.post('/api' + root + '/issues', {
    headers, data: {title: 'آماده‌سازی برای تحویل'},
  }), 201);

  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: 900});
    await page.goto('/search?q=' + encodeURIComponent('key = ' + issue.key));
    await expect(page.locator('.query-editor-label')).toHaveCSS('direction', 'rtl');
    for (const layer of ['textarea', 'pre']) {
      const field = page.locator('.query-input-wrap ' + layer);
      await expect(field).toHaveCSS('direction', 'ltr');
      await expect(field).toHaveCSS('text-align', 'start');
    }
    const header = page.locator('.query-results th:first-child');
    await expect(header).toHaveCSS('border-top-right-radius', '10px');
    await expect(header).toHaveCSS('border-top-left-radius', '0px');

    await page.goto(root + '/settings/workflow');
    const drawing = page.locator(width === 1440 ? '.wf-horizontal' : '.wf-vertical');
    await expect(drawing).toBeVisible();
    const nodes = drawing.locator('.wf-node');
    expect(await nodes.count()).toBeGreaterThan(1);
    expect(await nodes.first().evaluate((node, horizontal) => {
      const next = node.parentElement!.nextElementSibling!.querySelector('.wf-node')!;
      return horizontal ? node.getBoundingClientRect().x > next.getBoundingClientRect().x
        : node.getBoundingClientRect().y < next.getBoundingClientRect().y;
    }, width === 1440)).toBe(true);
    for (const node of await nodes.all()) {
      expect(await node.evaluate(rect => {
        const group = rect.parentElement!;
        const box = rect.getBoundingClientRect();
        const label = group.querySelector('.wf-node-labels')?.getBoundingClientRect();
        const dot = group.querySelector('circle')!.getBoundingClientRect();
        return label && label.left >= box.left && label.right < dot.left &&
          label.top >= box.top && label.bottom <= box.bottom;
      })).toBe(true);
    }
    expect(await drawing.locator('.wf-line').first().evaluate(path => (path as SVGPathElement).getScreenCTM()!.a)).toBeLessThan(0);
  }

  await page.goto('/profile/tokens');
  await page.locator('main button.btn.primary').first().click();
  const duration = page.locator('input[name="days"][type="number"]');
  await duration.fill('');
  await page.keyboard.insertText('۴۲');
  await expect(duration).toHaveValue('42');
  await duration.fill('');
  await page.keyboard.insertText('17');
  await expect(duration).toHaveValue('17');
});
