import type {Page as BrowserPage} from '@playwright/test';
import {webhookIssuedSchema, type Page, type WebhookDelivery} from '../packages/shared/src';
import {expect} from './fixtures';

export function watchWebhookCreation(page: BrowserPage, path: string) {
  return page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname === path)
    .then(async response => {
      expect(response.status()).toBe(201);
      return webhookIssuedSchema.parse(await response.json()).item.id;
    });
}

export async function expectWebhookDelivered(page: BrowserPage, path: string, eventId: string, eventName: string, timeout: number) {
  await expect.poll(async () => {
    const response = await page.request.get(path + '/deliveries');
    if (!response.ok()) return {http: response.status()};
    const {items} = await response.json() as Page<WebhookDelivery>;
    const delivery = items.find(item => item.eventId === eventId);
    return {http: response.status(), status: delivery?.status, error: delivery?.errorCode};
  }, {timeout, message: 'The signed receipt must be recorded in the delivery journal'}).toMatchObject({http: 200, status: 'delivered'});

  await page.getByRole('button', {name: 'Журнал доставок', exact: true}).click();
  const row = page.getByRole('row').filter({has: page.getByText(eventName, {exact: true})});
  await expect(row.getByRole('cell', {name: 'Доставлено', exact: true})).toBeVisible();
}
