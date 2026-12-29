import {expect, test} from './fixtures';
import {openMoreSections} from './project-navigation';
import {saveEvidenceScreenshot} from './screenshots';

const languages = {
  en:{open:'Open demo', history:'History', approvals:'Approvals', comments:'Comments'},
  ru:{open:'Открыть демо', history:'История', approvals:'Согласования', comments:'Комментарии'},
} as const;

for (const [locale, labels] of Object.entries(languages)) {
  for (const width of [390,1280]) {
    test(`demo showcase and visitor navigation in ${locale} at ${width}px`, async ({page, baseURL}) => {
      test.skip(process.env.E2E_TASKCUP_DEMO !== '1', 'Run against the dedicated demo installation');
      const failures = new Set<string>();
      page.on('response', response => {
        const url = new URL(response.url());
        if (url.origin === new URL(baseURL!).origin && ([403,404,429].includes(response.status()) || response.status() >= 500))
          failures.add(`${response.status()} ${response.request().method()} ${url.pathname}`);
      });
      const evidence = `showcase/${locale}-${width}`;
      const capture = async (name: string, ready: string) => {
        await expect(page.locator(ready).first()).toBeVisible();
        await expect(page.locator('.loading:visible, .notice.error:visible')).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await saveEvidenceScreenshot(page,`${evidence}/${name}.png`,{animations:'disabled'});
        expect([...failures]).toEqual([]);
      };
      await page.setViewportSize({width,height:width===390 ? 844 : 960});
      await page.goto('/demo?lang='+locale);
      await capture('entry','.demo-entry');
      await page.getByRole('button',{name:labels.open}).click();
      await capture('board','.board-card-ref a:visible');
      const boardUrl = page.url();
      let signedOut = false;
      try {
        await page.locator('.sprint-insights > button').click();
        await capture('sprint-insights','.sprint-insights-chart');
        await page.locator('.sprint-insights > button').click();
        if (width===390) await page.locator('.mobile-toggle').click();
        const project = page.locator('.project-link:visible').first();
        await expect(project).toBeVisible();
        const path = (await project.getAttribute('href'))!;
        await project.click();
        await capture('overview','.project-summary-metric');
        expect(await page.locator('.tabs').evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true);
        const tab = (name: string) => page.locator('.tabs a').and(page.locator(`[href="${path}/${name}"]`));
        for (const [name, ready] of [
          ['issues','.issue-table tbody tr'],['boards','.board-card-ref a:visible'],['backlog','.backlog-grid'],
          ['timeline','.timeline-gantt'],['calendar','.project-calendar'],['activity','.project-activity-items li'],
          ['reports','.report-surface[data-report-kind="burndown"]'],['releases','.release-table a'],['workflow','.wf-editor'],
          ['automation','.automation-template'],
        ] as const) {
          if (!await tab(name).isVisible()) await openMoreSections(page);
          await expect(tab(name)).toBeVisible();
          await tab(name).click();
          await capture(name,ready);
          if (name==='calendar') {
            await page.locator('.schedule-toolbar-actions button[aria-expanded]').click();
            await expect(page.locator('.calendar-unscheduled, .schedule-unscheduled').first()).toBeVisible();
          }
          if (name==='reports') {
            for (const kind of ['velocity','burnup','sprint'] as const) {
              if (width===390) await page.locator('.report-kind-mobile select').selectOption(kind);
              else await page.locator('.report-nav-kinds a').and(page.locator(`[href*="kind=${kind}"]`)).click();
              await expect(page).toHaveURL(new RegExp('kind='+kind));
              await capture(kind,`.report-surface[data-report-kind="${kind}"]`);
            }
          }
          if (name==='releases') {
            await page.locator('.release-table a').first().click();
            await capture('release-detail','.release-issue-table tbody tr');
            await page.locator('.releases-heading button').first().click();
            await capture('release-notes','.release-notes-preview');
            await page.keyboard.press('Escape');
          }
        }
        const navigate = async (target: string) => {
          if (width===390) await page.locator('.mobile-toggle').click();
          await page.locator(`.side-link[href="${target}"]:visible`).click();
        };
        await navigate('/dashboards');
        await capture('dashboard','.dashboard-widget .dashboard-issue-title');
        await expect(page.locator('.dashboard-toolbar button, .dashboard-toolbar a')).toHaveCount(0);
        await navigate('/boards');
        await capture('boards-directory','.board-directory-list a');
        await navigate('/projects');
        await capture('projects-directory','.project-catalogue .project-cell');
        await navigate('/search');
        await capture('search','.query-results-head h2 span');
        await page.locator('.query-mode button').first().click();
        await capture('search-simple','.query-simple input[type="search"]');
        await page.locator('.notification-toggle').click();
        await capture('notifications','.notification-panel-body[aria-busy="false"]');
        await page.keyboard.press('Escape');

        await page.goto(boardUrl);
        const firstIssue = page.locator('.board-card-ref a[href$="-1"]:visible');
        const issueUrl = (await firstIssue.getAttribute('href'))!;
        const quick = page.locator('.views-inline-create:visible').first();
        await quick.locator('button').first().click();
        await quick.locator('input').fill(locale==='ru' ? 'Проверить фильтры' : 'Review the filters');
        const inline = page.waitForResponse(response => /\/api\/boards\/[^/]+\/issues$/.test(response.url()) && response.request().method()==='POST');
        await quick.locator('input').press('Enter');
        expect((await inline).status()).toBe(201);
        await quick.locator('input').press('Escape');
        await page.locator('.board-card:visible').filter({has:firstIssue}).locator('[data-board-move]').click();
        const move = page.locator('.board-move-form');
        await move.locator('select').first().selectOption({index:1});
        await capture('move-card','.board-move-form');
        const moved = page.waitForResponse(response => response.url().endsWith('/move') && response.request().method()==='POST');
        await move.locator('button[type="submit"]').click();
        expect((await moved).status()).toBe(200);
        await expect(move).toHaveCount(0);

        await page.goto(issueUrl);
        await capture('issue','.issue-fields');
        await expect(page.locator('.issue-type[data-type="story"] [data-icon="bookmark"]').first()).toBeVisible();
        const title = await page.locator('.issue-card-title').innerText();
        await page.locator('.issue-controls .btn').first().click();
        const editor = page.getByRole('dialog');
        await editor.locator('input[name="title"]').fill(title+' ✓');
        await editor.locator('.component-picker-summary').click();
        await capture('edit-issue','.component-picker-options input');
        await editor.locator('button[type="submit"]').click();
        await expect(page.locator('.issue-card-title')).toHaveText(title+' ✓');
        await page.locator('.issue-status-trigger').click();
        const transition = page.waitForResponse(response => response.url().endsWith(issueUrl.replace('/browse/','/api/issues/')) && response.request().method()==='PATCH');
        await page.locator('.issue-transition-choices button').first().click();
        expect((await transition).status()).toBeLessThan(300);
        const activity = page.locator('.issue-segments');
        await activity.getByRole('button',{name:labels.history,exact:true}).click();
        await capture('issue-history','.issue-activity-item');
        await activity.getByRole('button',{name:labels.comments,exact:true}).click();
        const body = page.locator('.issue-comment-form [contenteditable="true"]:visible, .issue-comment-form textarea:visible').first();
        const comment = locale==='ru' ? 'Проверили на телефоне.' : 'Checked on a phone.';
        await page.locator('.issue-comment-placeholder').click();
        await body.fill(comment);
        await page.locator('.issue-comment-form button[type="submit"]').click();
        const note = page.locator('article.issue-comment').filter({hasText:comment});
        await expect(note).toBeVisible();
        await note.locator('button.issue-comment-action:not(.issue-danger)').click();
        await body.fill(comment+' ✓');
        await page.locator('.issue-comment-form button[type="submit"]').click();
        await expect(note.locator('.issue-comment-form')).toHaveCount(0);
        await expect(note).toContainText('✓');
        await capture('issue-comments','article.issue-comment');
        await note.locator('.issue-danger').click();
        await expect(note).toHaveCount(0);

        await page.goto(issueUrl.replace(/-1$/,'-3'));
        await page.locator('.issue-segments').getByRole('button',{name:labels.approvals,exact:true}).click();
        await capture('issue-approval','.approval-pending');
        await page.locator('.issue-section .approval-card .btn.primary').click();
        await expect(page.locator('.issue-section .approval-approved')).toBeVisible();
        await page.locator('.issue-create-trigger').click();
        await capture('create-issue','.issue-create-dialog input[name="title"]');
        await page.locator('.issue-create-dialog input[name="title"]').fill(locale==='ru' ? 'Проверить экран оплаты' : 'Review the payment screen');
        const created = page.waitForResponse(response => /\/api\/projects\/[^/]+\/issues$/.test(response.url()) && response.request().method()==='POST');
        await page.locator('.issue-create-dialog button[type="submit"]').click();
        expect((await created).status()).toBe(201);
        await expect(page.locator('.issue-create-dialog')).toHaveCount(0);
        await page.locator('.user-menu summary').click();
        await page.locator('.user-menu button').filter({has:page.locator('[data-icon="logout"]')}).click();
        await expect(page.locator('.demo-entry')).toBeVisible();
        signedOut = true;
      } finally {
        if (!signedOut) await page.request.post('/api/auth/logout',{headers:{origin:new URL(baseURL!).origin,'x-taskcup-request':'1'}});
      }
      expect([...failures]).toEqual([]);
    });
  }
}

test('demo two-tab navigation stays below admission limits', async ({page, context, baseURL}) => {
  test.skip(process.env.E2E_TASKCUP_DEMO !== '1', 'Run against the dedicated demo installation');
  const limited: string[] = [];
  context.on('response', response => {
    if (response.status() === 429) limited.push(new URL(response.url()).pathname);
  });
  await page.goto('/demo?lang=en');
  await page.getByRole('button',{name:languages.en.open}).click();
  const reference = page.locator('.board-card-ref a:visible').first();
  await expect(reference).toBeVisible();
  const board = page.url();
  const issue = (await reference.getAttribute('href'))!;
  const second = await context.newPage();
  try {
    await Promise.all([reference.click(),second.goto('/dashboards')]);
    await expect(page.locator('.issue-fields')).toBeVisible();
    await expect(second.locator('.dashboard-widget .dashboard-issue-title').first()).toBeVisible();
    await Promise.all([page.goto(board,{waitUntil:'domcontentloaded'}),second.goto(issue,{waitUntil:'domcontentloaded'})]);
    await Promise.all([page.goto('/dashboards'),second.goto(board)]);
    await expect(page.locator('.dashboard-widget .dashboard-issue-title').first()).toBeVisible();
    await expect(second.locator('.board-card-ref a:visible').first()).toBeVisible();
    expect(limited).toEqual([]);
  } finally {
    await page.request.post('/api/auth/logout',{headers:{origin:new URL(baseURL!).origin,'x-taskcup-request':'1'}});
  }
});

test('demo board waits for Retry-After and renders cards after a 429', async ({page, baseURL}) => {
  test.skip(process.env.E2E_TASKCUP_DEMO !== '1', 'Run against the dedicated demo installation');
  const requests: number[] = [];
  let target: URL | undefined;
  await page.route(/\/api\/boards\/[^/]+\/cards\?/, async route => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has('columnId')) return route.continue();
    target ??= url;
    if (url.href !== target.href) return route.continue();
    requests.push(performance.now());
    if (requests.length !== 1) return route.continue();
    await route.fulfill({status:429,headers:{'Retry-After':'1'},json:{error:{code:'RATE_LIMITED',message:'Too Many Requests'}}});
  });
  await page.goto('/demo?lang=en');
  try {
    await page.getByRole('button',{name:languages.en.open}).click();
    await expect.poll(() => requests.length).toBeGreaterThanOrEqual(2);
    expect(requests[1]! - requests[0]!).toBeGreaterThanOrEqual(975);
    const column = page.locator(`.board-cell[data-board-column="${target!.searchParams.get('columnId')}"]`);
    await expect(column.locator('.board-card-ref a:visible').first()).toBeVisible();
  } finally {
    await page.request.post('/api/auth/logout',{headers:{origin:new URL(baseURL!).origin,'x-taskcup-request':'1'}});
  }
});
