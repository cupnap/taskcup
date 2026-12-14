import {saveEvidenceScreenshot} from './screenshots';
import { expect, type Page } from '@playwright/test';
import { readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {AppLocale} from '../packages/shared/src';

type Dictionary = Record<string, readonly [string, string]>;
const modules = join(__dirname, '../apps/web/src/modules');

async function messageKeys() {
  const keys: string[] = [];
  for (const name of readdirSync(modules)) {
    if (!readdirSync(join(modules, name)).includes('messages.ts')) continue;
    const dictionary = (await import(join(modules, name, 'messages.ts'))).default as Dictionary;
    keys.push(...Object.keys(dictionary).map(key => name + '.' + key));
  }
  return new Set(keys);
}
const known = messageKeys();

export type Findings = {
  rawKeys: string[];
  truncated: string[];
  truncatedHeader: string[];
  nativeControls: string[];
};

export async function inspect(page: Page): Promise<Findings> {
  const keys = [...await known];
  return page.evaluate((list) => {
    const keys = new Set(list);
    const visible = (element: Element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const collapsed = element.closest('details:not([open])');
      if (collapsed && !element.closest('summary')) return false;
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const describe = (element: Element) =>
      element.tagName.toLowerCase() + (element.className && typeof element.className === 'string' ? '.' + element.className.split(' ')[0] : '') +
      ' «' + (element.textContent ?? '').trim().slice(0, 60) + '»';
    const texts: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.textContent?.trim();
      if (value && node.parentElement && visible(node.parentElement)) texts.push(value);
    }
    for (const element of document.querySelectorAll('[placeholder],[aria-label],[title]'))
      for (const attribute of ['placeholder', 'aria-label', 'title'])
        if (element.getAttribute(attribute)) texts.push(element.getAttribute(attribute)!);
    const rawKeys = texts.filter(text => text.split(/\s+/).some(word => keys.has(word.replace(/[.,:;!?»«()]+$/u, ''))));
    const clipped = [...document.querySelectorAll('body *')]
      .filter(element => visible(element) && getComputedStyle(element).textOverflow === 'ellipsis' &&
        element.scrollWidth > element.clientWidth + 1);
    const intentional = (element: Element) =>
      (element.getAttribute('title') ?? '').trim() !== '' && element.getAttribute('title')!.trim() === (element.textContent ?? '').trim();
    const sidebarEntry = (element: Element) => !!element.closest('aside.sidebar') &&
      [element.getAttribute('title'), element.closest('a[title]')?.getAttribute('title')]
        .some(title => !!title?.trim() && title.trim() === (element.textContent ?? '').trim());
    const truncated = clipped.filter(element => !element.closest('.topbar') && !sidebarEntry(element)).map(describe);
    const truncatedHeader = clipped
      .filter(element => element.closest('.topbar') && !element.closest('.crumb-project') && !intentional(element)).map(describe);
    const nativeControls = [...document.querySelectorAll(
      'input[type=date],input[type=time],input[type=datetime-local],input[type=month],input[type=week],input[type=color],input[type=file]',
    )].filter(element => visible(element)).map(element => 'input[type=' + element.getAttribute('type') + '] ' + (element.getAttribute('name') ?? ''));
    return {rawKeys, truncated, truncatedHeader, nativeControls};
  }, keys);
}

export async function captureScreen(
  page: Page, folder: string, screen: string, themes: readonly ('light' | 'dark')[] = ['light', 'dark'],
  beforeCapture?: () => Promise<void>,
  locale: AppLocale = 'ru',
  options: {fullPage?:boolean} = {},
) {
  const root = process.env.EVIDENCE_DIR;
  const target = root ? join(root, folder) : undefined;
  if (target) await mkdir(target, {recursive: true});
  const report: Record<string, Findings> = {};
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of themes) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await page.evaluate(() => document.fonts.ready);
      await beforeCapture?.();
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth), {message: screen + ' at ' + width})
        .toBeLessThanOrEqual(width);
      const findings = await inspect(page);
      expect(findings.rawKeys, screen + ' shows raw message keys').toEqual([]);
      expect(findings.truncatedHeader, screen + ' cuts the page name in the header at ' + width).toEqual([]);
      report[width + '-' + theme] = findings;
      await saveEvidenceScreenshot(page, join(folder, screen + '-' + locale + '-' + width + '-' + theme + '.png'), {
        animations: 'disabled', fullPage:options.fullPage ?? true
      });
    }
  }
  if (target) await writeFile(join(target, screen + (locale === 'ru' ? '' : '-'+locale) + '.json'), JSON.stringify(report, null, 1));
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
  return report;
}
