import {saveEvidenceScreenshot} from './screenshots';
import { expect, type APIResponse, type Locator, type Page, type Response } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import type { WebhookPayload } from '../packages/shared/src';

export const receiverOrigin = 'http://webhook-receiver:3005';

export type Receipt = {body: string; signature: string};
type Theme = 'light' | 'dark';
type CaptureOptions = {dark?: boolean; fullPage?: boolean; app?: boolean; settle?: (theme: Theme) => Promise<void>};

export async function body<T>(response: APIResponse | Response, status: number): Promise<T> {
  const text = response.status() === 204 ? '' : await response.text();
  expect(response.status(), text).toBe(status);
  return (text ? JSON.parse(text) : undefined) as T;
}

export async function capture(page: Page, step: string, {dark = false, fullPage = false, app = true, settle}: CaptureOptions = {}) {
  const viewport = page.viewportSize() ?? {width: 1440, height: 960};
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of dark ? (['light', 'dark'] as const) : (['light'] as const)) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      if (app) await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
      await settle?.(theme);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, join('integration-workflows', `${step}-ru-${width}-${theme}.png`), {animations: 'disabled', fullPage});
    }
  }
  await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme: 'light'});
}

export function callWithToken(baseURL: string, secret: string, method: 'GET' | 'POST', path: string, data?: unknown) {
  const args = ['--silent', '--show-error', '--max-time', '10', '--header', '@-', '--request', method, '--write-out', '\n%{http_code}'];
  if (data !== undefined) args.push('--data-binary', JSON.stringify(data));
  // The bearer secret goes over stdin, so process arguments and failure traces never contain it.
  const result = spawnSync('curl', [...args, baseURL + '/api' + path], {
    input: 'Authorization: Bearer ' + secret + '\nContent-Type: application/json\n', encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  const split = result.stdout.lastIndexOf('\n');
  const text = result.stdout.slice(0, split);
  return {status: Number(result.stdout.slice(split + 1)), body: (text ? JSON.parse(text) : undefined) as unknown};
}

export async function receiptsOf(page: Page, tag: string) {
  return body<Receipt[]>(await page.request.get(receiverOrigin + '/received/' + tag), 200);
}

export function signedPayload(receipt: Receipt, secret: string) {
  const [, stamp, mac] = /^t=(\d+),v1=([\da-f]{64})$/.exec(receipt.signature) ?? [];
  expect(mac, 'webhook signature').toBe(createHmac('sha256', secret).update(stamp + '.' + receipt.body).digest('hex'));
  return JSON.parse(receipt.body) as WebhookPayload;
}

export const issueKeys = (payload: WebhookPayload) =>
  payload.objects.flatMap(item => item.kind === 'issue' ? [item.key] : []).sort();

export type BridgeReply = {ok: boolean; status?: number; title?: string};

export function bridgeGet(panel: Locator, path: string) {
  return panel.contentFrame().locator('iframe').contentFrame().locator('body').evaluate((_body, target) =>
    new Promise<BridgeReply>((resolve, reject) => {
      const id = 'probe-' + Math.random().toString(36).slice(2);
      const timer = setTimeout(() => reject(Error('Bridge did not respond')), 5000);
      const listen = (event: MessageEvent) => {
        if (event.source !== window.parent || event.data?.type !== 'response' || event.data.id !== id) return;
        clearTimeout(timer);
        removeEventListener('message', listen);
        resolve({ok: event.data.ok, status: event.data.error?.status, title: event.data.data?.title});
      };
      addEventListener('message', listen);
      window.parent.postMessage({type: 'request', id, path: target, method: 'GET'}, '*');
    }), path);
}
