import type {Locator, Page} from '@playwright/test';
import {join} from 'node:path';

type ScreenshotOptions = Omit<NonNullable<Parameters<Page['screenshot']>[0]>, 'path'>;

export async function saveEvidenceScreenshot(target: Page | Locator, file: string, options?: ScreenshotOptions) {
  const root = process.env.EVIDENCE_DIR;
  if (process.env.E2E_SCREENSHOTS !== '1' || !root) return;
  await target.screenshot({...options, path: join(root, file)});
}

// Some specs upload these images or assert properties of the pixels.
export function screenshotBuffer(page: Page, options?: ScreenshotOptions) {
  return page.screenshot(options);
}
