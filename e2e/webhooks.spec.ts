import {saveEvidenceScreenshot} from './screenshots';
import { type Page } from '@playwright/test';
import { createHmac, randomBytes } from 'node:crypto';
import type { WebhookPayload } from '../packages/shared/src';
import { expect, signIn, test } from './fixtures';
import { expectWebhookDelivered, watchWebhookCreation } from './webhook-journal';

test.use({trace:'off', locale:'ru-RU'});

async function capture(page: Page, screen: string) {
  const viewport = page.viewportSize();
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390 ? 844 : 960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      await page.evaluate(() => document.fonts.ready);
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (screen==='exclude-body') await page.getByLabel('Отправлять без тела запроса').scrollIntoViewIfNeeded();
      await saveEvidenceScreenshot(page, 'webhooks-'+screen+'-ru-'+width+'-'+theme+'.png', {animations:'disabled', fullPage:screen==='journal'});
    }
  }
  if (viewport) await page.setViewportSize(viewport);
  await page.emulateMedia({colorScheme:'light'});
}

test('a project webhook sends a signed issue edit to the Compose receiver and shows its journal',
  {tag:'@fixture:webhook-receiver'}, async ({page, baseURL, administrator: account}) => {
  page.setDefaultTimeout(10000);
  const headers = await signIn(page.request,account,baseURL!);
  const configure = async (language: 'ru' | 'en') =>
    expect((await page.request.patch('/api/profile',{
      headers,data:{name:account.name,language,theme:'system'},
    })).status()).toBe(200);
  await configure('ru');

  const tag = randomBytes(6).toString('hex');
  const projectResponse = await page.request.post('/api/projects',{
    headers,data:{key:'WH'+tag.slice(0,7).toUpperCase(),name:'Поставка и возвраты'},
  });
  expect(projectResponse.status()).toBe(201);
  const project = await projectResponse.json() as {id:string};
  const api = '/api/projects/'+project.id;
  const projectWebhooks = '/projects/'+project.id+'/settings/webhooks';
  const issueResponse = await page.request.post(api+'/issues',{headers,data:{
    title:'Проверить ночной остаток',labels:['warehouse'],
  }});
  expect(issueResponse.status()).toBe(201);
  const issue = await issueResponse.json() as {key:string};
  const receiver = 'http://webhook-receiver:3005';
  const config = {name:'Сверка складских остатков',url:receiver+'/events/'+tag};
  await page.goto(projectWebhooks);
  await page.getByRole('button',{name:'Создать вебхук',exact:true}).click();
  await page.getByLabel('Название',{exact:true}).fill(config.name);
  await page.getByLabel('URL получателя',{exact:true}).fill(config.url);
  const filter = page.getByLabel('Запрос TQL',{exact:true});
  await filter.fill('lab');
  await expect(page.getByRole('option',{name:/^labels/})).toBeVisible();
  await filter.fill('labels IN (warehouse)');
  await page.getByLabel('Задача обновлена',{exact:true}).check();
  const saved = watchWebhookCreation(page, api + '/webhooks');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  const subscriptionId = await saved;
  const secretInput = page.getByLabel('Секрет подписи',{exact:true});
  await expect(secretInput).toBeVisible();
  const secret = await secretInput.inputValue();
  expect(/^whsec_[\w-]{43}$/.test(secret)).toBe(true);
  await page.getByRole('button',{name:'Готово',exact:true}).click();
  await expect(secretInput).toHaveCount(0);
  await expect(page.getByText(config.name,{exact:true})).toBeVisible();
  await capture(page,'project');

  const newTitle = 'Остатки склада теперь сверены';
  expect((await page.request.patch('/api/issues/'+issue.key,{headers,data:{title:newTitle}})).status()).toBe(200);
  type Receipt = {body:string;signature:string};
  const readReceiver = async () => await (await page.request.get(receiver+'/received/'+tag)).json() as Receipt[];
  await expect.poll(async () => (await readReceiver()).length).toBe(1);
  const {body,signature} = (await readReceiver())[0]!;
  const [, stamp, mac] = /^t=(\d+),v1=([\da-f]{64})$/.exec(signature) ?? [];
  expect(mac === createHmac('sha256',secret).update(stamp+'.'+body).digest('hex')).toBe(true);
  const payload = JSON.parse(body) as WebhookPayload;
  expect(payload.event).toBe('issue.updated');
  expect(payload.objects).toHaveLength(1);
  expect(payload.objects[0]).toMatchObject({kind:'issue',key:issue.key,
    changes:[{field:'title',before:'Проверить ночной остаток',after:newTitle}],
  });

  await expectWebhookDelivered(page, api + '/webhooks/' + subscriptionId, payload.id, 'Задача обновлена', 10_000);
  await capture(page,'journal');
  await page.getByRole('button',{name:'Подробности',exact:true}).click();
  await expect(page.getByText('Принято локальным приёмником',{exact:true})).toBeVisible();
  await expect(page.getByText(payload.id,{exact:false}).last()).toBeVisible();
  const request = page.getByRole('dialog').locator('section').filter({
    has:page.getByRole('heading',{name:'Запрос',exact:true}),
  });
  const formattedBody = JSON.stringify(payload,null,2);
  expect.soft(await request.getByLabel('Тело',{exact:true}).textContent()).toBe(formattedBody);
  const copy = request.getByRole('button',{name:'Копировать',exact:true});
  await expect(copy).toBeVisible();
  await capture(page,'delivery');
  await copy.click();
  // Pasting also exercises the self-hosted HTTP origin, where the Clipboard API is unavailable.
  await page.getByRole('dialog').evaluate(dialog => dialog.append(document.createElement('textarea')));
  const pasteTarget = page.getByRole('dialog').getByRole('textbox');
  await pasteTarget.focus();
  await pasteTarget.press('Control+v');
  await expect(pasteTarget).toHaveValue(formattedBody);

  await page.goto(projectWebhooks);
  await page.getByRole('button',{name:'Журнал доставок',exact:true}).click();
  await page.getByRole('button',{name:'Редактировать',exact:true}).click();
  const excludeBody = page.getByLabel('Отправлять без тела запроса');
  await expect(excludeBody).not.toBeChecked();
  await excludeBody.check();
  await capture(page,'exclude-body');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  await expect(excludeBody).toHaveCount(0);
  expect((await page.request.patch('/api/issues/'+issue.key,{headers,data:{title:'Сигнал без содержимого задачи'}})).status()).toBe(200);
  await expect.poll(async ()=>(await readReceiver()).length).toBe(2);
  const empty=(await readReceiver())[1]!;
  const [, emptyStamp, emptyMac] = /^t=(\d+),v1=([\da-f]{64})$/.exec(empty.signature) ?? [];
  expect(empty.body).toBe('');
  expect(emptyMac === createHmac('sha256',secret).update(emptyStamp+'.').digest('hex')).toBe(true);

  expect((await page.request.post('/api/admin/webhooks',{headers,data:{
    ...config,name:'Резервный получатель',events:['project.archived'],enabled:false,
  }})).status()).toBe(201);
  await page.goto('/admin/webhooks');
  await expect(page.getByRole('navigation',{name:'Хлебные крошки'})).toHaveCount(1);
  await expect(page.getByText('Резервный получатель',{exact:true})).toBeVisible();
  await capture(page,'admin');
  try {
    await configure('en');
    await page.reload();
    await expect(page.getByRole('heading',{name:'Webhooks',exact:true}).first()).toBeVisible();
  } finally {
    await configure('ru');
  }
});
