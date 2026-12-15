import {expect, test} from './fixtures';
import {saveEvidenceScreenshot} from './screenshots';
import {demoFeedbackUrl, demoInstallUrl} from '../apps/web/src/modules/demo/copy';

const cases = {
  en: {entry: '/', button: 'Open demo', dismiss: 'Dismiss demo notice'},
  ru: {entry: '/', button: 'Открыть демо', dismiss: 'Закрыть уведомление о демо'},
  fa: {entry: '/demo?lang=fa', button: 'باز کردن دمو', dismiss: 'بستن پیام دمو'},
  ja: {entry: '/?lang=ja', button: 'デモを開く', dismiss: 'デモのお知らせを閉じる'},
} as const;

test('ordinary installation has no demo endpoint, entry or notice', async ({page}) => {
  test.skip(process.env.E2E_TASKCUP_DEMO === '1', 'Run against the ordinary installation');
  expect((await page.request.get('/api/demo')).status()).toBe(404);
  await page.goto('/demo');
  await expect(page.locator('.auth-page')).toBeVisible();
  await expect(page.locator('.demo-entry, .demo-banner, meta[name="robots"][content*="noindex"]')).toHaveCount(0);
});

for (const [locale, scenario] of Object.entries(cases)) {
  test.describe(locale, () => {
    test.use({locale: locale === 'fa' || locale === 'ja' ? 'en-US' : locale});
    test.afterEach(async ({page, baseURL}) => {
      if (process.env.E2E_TASKCUP_DEMO === '1' && baseURL) await page.request.post('/api/auth/logout', {
        headers: {origin: new URL(baseURL).origin, 'x-taskcup-request': '1'},
      });
    });
    for (const width of [390, 1280]) {
      test(`one click opens the active sprint and an issue at ${width}px`, async ({page}) => {
        test.skip(process.env.E2E_TASKCUP_DEMO !== '1', 'Run against the dedicated demo installation');
        const evidence = `demo/${locale}-${width}`;
        const rejected = new Set<string>();
        page.on('response', response => {
          const path = new URL(response.url()).pathname;
          if (path.startsWith('/api/') && ([403, 404, 429].includes(response.status()) || response.status() >= 500))
            rejected.add(`${response.status()} ${response.request().method()} ${path}`);
        });
        await page.setViewportSize({width, height: width === 390 ? 844 : 960});
        await page.goto(scenario.entry);
        const start = page.getByRole('button', {name: scenario.button});
        await expect(start).toBeVisible();
        await expect(page.locator('html')).toHaveAttribute('dir', locale === 'fa' ? 'rtl' : 'ltr');
        await expect(page.locator('select option')).toHaveCount(15);
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
        await saveEvidenceScreenshot(page, `${evidence}/entry.png`, {animations: 'disabled'});

        await start.click();
        await expect(page).toHaveURL(/\/boards\/[0-9a-f-]+$/);
        await expect(page.locator('html')).toHaveAttribute('lang', locale);
        await expect(page.locator('.board-sprint-meta strong')).toBeVisible();
        const reference = page.locator('.board-card-ref a:visible').first();
        await expect(reference).toBeVisible();
        const banner = page.locator('.demo-banner');
        await expect(banner.locator(`a[href="${demoInstallUrl}"]`)).toBeVisible();
        await expect(banner.locator(`a[href="${demoFeedbackUrl}"]`)).toBeVisible();
        expect((await banner.boundingBox())!.height).toBeLessThan(100);
        await saveEvidenceScreenshot(page, `${evidence}/board.png`, {animations: 'disabled'});
        await saveEvidenceScreenshot(banner, `${evidence}/notice.png`, {animations: 'disabled'});

        await reference.click();
        await expect(page).toHaveURL(/\/browse\/[\w-]+$/);
        await expect(page.locator('.issue-title-block')).toBeVisible();
        await expect(page.locator('.issue-fields')).toBeVisible();
        await expect(page.locator('.issue-type[data-type="story"] [data-icon="bookmark"]').first()).toBeVisible();
        await expect(page.locator('.issue-card .loading')).toHaveCount(0);
        await expect(page.locator('.issue-card .notice.error')).toHaveCount(0);
        await saveEvidenceScreenshot(page, `${evidence}/issue.png`, {animations: 'disabled'});
        await page.getByRole('button', {name: scenario.dismiss}).click();
        await expect(banner).toHaveCount(0);
        await expect(page.locator('#main')).toBeFocused();
        expect([...rejected].sort()).toEqual([]);
      });
    }
  });
}
