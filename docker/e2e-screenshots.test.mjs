import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {e2eScreenshots} from './e2e-screenshots.mjs';

RuleTester.describe = describe;
RuleTester.it = it;
new RuleTester().run('e2e-screenshots', e2eScreenshots, {
  valid: [
    'await saveEvidenceScreenshot(page, "layout.png");',
    'const png = await screenshotBuffer(page);',
    'await expect(page).toHaveScreenshot();',
  ],
  invalid: [
    'await page.screenshot({path: "layout.png"});',
    'const png = await page["screenshot"]();',
    'await page.getByRole("dialog").screenshot();',
  ].map(code => ({code, errors: [{messageId: 'helper'}]})),
});
