import {saveEvidenceScreenshot} from './screenshots';
import type {Locator, Page} from '@playwright/test';
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {FilterSubscription, OwnedFilterSubscription, Page as ResultPage, QuerySavedFilter, User} from '../packages/shared/src';
import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {inspect, type Findings} from './screen-audit';

async function capture(page:Page, screen:string, surface:Locator, locale:'ru'|'en', dialog = true) {
  const folder = process.env.EVIDENCE_DIR && join(process.env.EVIDENCE_DIR,'filter-subscriptions-review');
  if (folder) await mkdir(folder,{recursive:true});
  const report:Record<string, Findings> = {};
  for (const [width,height] of [[1440,960],[390,844]] as const) {
    await page.setViewportSize({width,height});
    for (const colorScheme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang',locale);
      await page.evaluate(() => document.fonts.ready);
      const layout = await surface.evaluate((element,dialog) => {
        const bounds = element.getBoundingClientRect();
        return {
          insideViewport:bounds.left>=0 && bounds.right<=window.innerWidth &&
            (!dialog || (bounds.top>=0 && bounds.bottom<=window.innerHeight)),
          noHorizontalOverflow:element.scrollWidth<=element.clientWidth+1 && document.documentElement.scrollWidth<=window.innerWidth,
          theme:getComputedStyle(document.documentElement).colorScheme,
        };
      },dialog);
      expect(layout).toEqual({insideViewport:true,noHorizontalOverflow:true,theme:colorScheme});
      const findings = await inspect(page);
      expect(findings,screen+' at '+width+' in '+colorScheme).toEqual({
        rawKeys:[],truncated:[],truncatedHeader:[],nativeControls:[],
      });
      report[width+'-'+colorScheme] = findings;
      await saveEvidenceScreenshot(page, join('filter-subscriptions-review', screen+'-'+locale+'-'+width+'-'+colorScheme+'.png'), {
        animations:'disabled', fullPage:!dialog
      });
    }
  }
  if (folder) await writeFile(join(folder,screen+'-'+locale+'.json'),JSON.stringify(report,null,1));
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'light'});
}

for (const locale of ['ru','en'] as const) test('saved filter subscriptions support scheduling, editing, sending, and removal in '+locale, async ({
  page, baseURL, administrator,
}) => {
  const {request} = page;
  const label = (ru:string,en:string) => locale==='ru' ? ru : en;
  const headers = await signIn(request, administrator, baseURL!);
  const profile = await request.patch('/api/profile', {
    headers, data:{name:administrator.name, language:locale, theme:'system', timeZone:'Europe/Athens'},
  });
  expect(profile.status(), await profile.text()).toBe(200);
  const {id: userId} = await profile.json() as User;
  const key = projectKey('SUB');
  const project = await request.post('/api/projects', {headers, data:{name:label('Приёмка грузов','Cargo receipt'), key}});
  expect(project.status(), await project.text()).toBe(201);
  const saved = await request.post('/api/query/filters', {headers, data:{
    name:label('Рейсы на приёмку','Inbound shipments'), q:'project = '+key, share:{kind:'private'},
  }});
  expect(saved.status(),await saved.text()).toBe(201);
  const filter = await saved.json() as QuerySavedFilter;
  const groupName = label('Дежурная смена ','Duty shift ')+key;
  const group = await request.post('/api/permissions/directory/groups', {headers, data:{name:groupName}});
  expect(group.status(), await group.text()).toBe(201);
  const {id:groupId} = await group.json() as {id:string};
  const membership = await request.put('/api/permissions/directory/groups/'+groupId+'/members/'+userId, {headers});
  expect(membership.status(), await membership.text()).toBe(204);

  await page.goto('/search/filters/'+filter.id);
  const open = page.getByRole('button', {name:label('Подписки','Subscriptions'), exact:true});
  await open.focus();
  await expect(open).toBeFocused();
  await page.keyboard.press('Enter');
  const list = page.getByRole('dialog', {name:label('Подписки на фильтр','Filter subscriptions')});
  await expect(list.getByText(label('Подписок пока нет','No subscriptions yet'))).toBeVisible();
  const add = list.getByRole('button', {name:label('Новая подписка','New subscription')});
  await expect(add).toBeFocused();
  await capture(page,'empty',list,locale);
  await add.click();

  const create = page.getByRole('dialog', {name:label('Новая подписка','New subscription')});
  await expect(create.getByLabel(label('Получатель','Recipient'), {exact:true})).toBeFocused();
  await create.getByLabel(label('Периодичность','Frequency')).selectOption('interval');
  await expect(create.getByLabel(label('Часовой пояс','Time zone'))).toHaveValue('Europe/Athens');
  await capture(page,'new-interval',create,locale);
  await create.getByLabel(label('Периодичность','Frequency')).selectOption('weekly');
  await create.getByRole('checkbox', {name:label('среда','Wednesday'), exact:true}).check();
  await create.getByLabel(label('Время отправки','Delivery time')).fill('09:30');
  await expect(create.getByLabel(label('Часовой пояс','Time zone'))).toHaveValue('Europe/Athens');
  await capture(page,'new-weekly',create,locale);
  await create.getByRole('button', {name:label('Создать подписку','Create subscription')}).click();
  await expect(list.getByText(label('Подписка создана.','Subscription created.'))).toBeVisible();
  const personal = list.getByRole('listitem').filter({has: page.getByText(label('Мне','Me'), {exact:true})});
  await expect(personal.getByText(label('Еженедельно','Weekly'), {exact:false})).toBeVisible();

  await add.click();
  await create.getByLabel(label('Получатель','Recipient'), {exact:true}).selectOption('group');
  await create.getByLabel(label('Группа получателей','Recipient group')).selectOption(groupId);
  await create.getByLabel(label('Периодичность','Frequency')).selectOption('cron');
  await create.getByLabel(label('Выражение cron','Cron expression')).fill('0 15 8 ? * MON-FRI');
  await capture(page,'new-group-cron',create,locale);
  await create.getByRole('button', {name:label('Создать подписку','Create subscription')}).click();
  const grouped = list.getByRole('listitem').filter({hasText:groupName});
  await expect(grouped).toBeVisible();
  await capture(page,'list',list,locale);

  await personal.getByRole('button', {name:label('Изменить','Edit')}).click();
  const edit = page.getByRole('dialog', {name:label('Изменить подписку','Edit subscription')});
  await expect(edit.getByLabel(label('Время отправки','Delivery time'))).toHaveValue(locale==='ru' ? '09:30' : /^09:30\sAM$/);
  await edit.getByRole('checkbox', {name:label('Только если найдены задачи','Only when issues are found')}).uncheck();
  await capture(page,'edit',edit,locale);
  await edit.getByRole('button', {name:label('Сохранить','Save')}).click();
  await expect(list.getByText(label('Подписка сохранена.','Subscription saved.'))).toBeVisible();
  await expect(personal.getByText(label('В том числе без результатов','Include empty results'))).toBeVisible();
  await personal.getByRole('button', {name:label('Запустить сейчас','Run now')}).click();
  await expect(list.getByRole('status').filter({hasText:label('Рассылка поставлена в очередь.','Digest queued.')})).toBeVisible();
  await expect(personal.getByTestId('subscription-last-run')).toHaveAttribute('datetime', /T/);

  // The API mail tests exercise the real one-click link. Here present its paused response
  // in both subscription views without changing this browser's shared SMTP configuration.
  const subscriptionLists = new RegExp('/api/query/(?:filters/'+filter.id+'/)?subscriptions\\?');
  await page.route(subscriptionLists, async route => {
    const response = await route.fetch();
    const data = await response.json() as ResultPage<OwnedFilterSubscription>;
    await route.fulfill({response,json:{...data,items:data.items.map(item => item.recipient.kind==='personal'
      ? {...item,pauseReason:'unsubscribed',nextRunAt:null} : item),
    }});
  });
  await page.reload();
  await open.click();
  const pausedFromEmail = label('Рассылка приостановлена после отписки по ссылке из письма.',
    'Paused after unsubscribing through the email link.');
  await expect(personal.getByText(pausedFromEmail)).toBeVisible();
  await expect(personal.getByRole('button',{name:label('Возобновить','Resume')})).toBeEnabled();
  await capture(page,'personal-unsubscribed-filter',list,locale);
  await list.getByRole('link',{name:label('Мои подписки','My subscriptions')}).click();
  const owned = page.getByTestId('owned-filter-subscriptions');
  await expect(owned.getByText(pausedFromEmail)).toBeVisible();
  await capture(page,'personal-unsubscribed-owned',owned,locale,false);
  await page.unroute(subscriptionLists);
  await page.goto('/search/filters/'+filter.id);
  await open.click();
  await personal.getByRole('button', {name:label('Удалить','Delete'), exact:true}).click();
  await expect(list.getByRole('button', {name:label('Отмена','Cancel'), exact:true})).toBeFocused();
  await capture(page,'confirm-delete',list,locale);
  await list.getByRole('button', {name:label('Удалить подписку','Delete subscription')}).click();
  await expect(list.getByText(label('Подписка удалена.','Subscription deleted.'))).toBeVisible();
  await expect(personal).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(open).toBeFocused();

  const response = await request.get('/api/query/filters/'+filter.id+'/subscriptions');
  expect(response.status(), await response.text()).toBe(200);
  const subscriptions = (await response.json() as ResultPage<FilterSubscription>).items;
  expect(subscriptions.map(({recipient})=>recipient)).toEqual([{kind:'group',id:groupId}]);
  await open.click();
  await list.getByRole('link',{name:label('Мои подписки','My subscriptions')}).click();
  const received = page.getByRole('region',{name:label('Групповые рассылки','Group digests')});
  const receivedGroup = received.getByRole('listitem').filter({hasText:groupName});
  await expect(receivedGroup).toBeVisible();
  await capture(page,'received-group-digest',received,locale,false);
  await receivedGroup.getByRole('button',{name:label('Отписаться','Unsubscribe')}).click();
  await expect(received.getByRole('status').filter({hasText:label('Вы отписались от рассылки.','You unsubscribed from this digest.')})).toBeVisible();
  await expect(received.getByRole('heading')).toBeFocused();
  const notReceiving = label('Вы не получаете эту рассылку.','You are not receiving this digest.');
  await expect(receivedGroup.getByText(notReceiving)).toBeVisible();
  await page.reload();
  const restore = receivedGroup.getByRole('button',{name:label('Вернуть получение','Receive again')});
  await expect(restore).toBeEnabled();
  await capture(page,'received-group-unsubscribed',received,locale,false);
  await restore.focus();
  await page.keyboard.press('Enter');
  await expect(received.getByRole('status').filter({hasText:label('Получение рассылки возобновлено.','You will receive this digest again.')})).toBeVisible();
  await expect(received.getByRole('heading')).toBeFocused();
  await expect(receivedGroup.getByText(notReceiving)).toHaveCount(0);
  await expect(receivedGroup.getByRole('button',{name:label('Отписаться','Unsubscribe')})).toBeEnabled();
  const ownedFilter = owned.getByRole('link',{name:filter.name,exact:true});
  await expect(ownedFilter).toBeVisible();
  await expect(ownedFilter).toHaveAttribute('href','/search/filters/'+filter.id);

  const revoked = await request.delete('/api/permissions/directory/groups/'+groupId+'/members/'+userId, {headers});
  expect(revoked.status(),await revoked.text()).toBe(204);
  await page.goto('/search/filters/'+filter.id);
  await page.getByRole('button', {name:label('Подписки','Subscriptions'),exact:true}).click();
  const unavailable = page.getByRole('listitem').filter({hasText:label('Получатель недоступен','Recipient unavailable')});
  await expect(unavailable.getByRole('button',{name:label('Запустить сейчас','Run now')})).toBeDisabled();
  await expect(unavailable.getByRole('button',{name:label('Удалить','Delete')})).toBeEnabled();
  await unavailable.getByRole('button',{name:label('Изменить','Edit')}).click();
  const unavailableForm = page.getByRole('dialog',{name:label('Изменить подписку','Edit subscription')});
  const save = unavailableForm.getByRole('button',{name:label('Сохранить','Save'),exact:true});
  await expect(save).toBeDisabled();
  await capture(page,'edit-unavailable-recipient',unavailableForm,locale);
  await unavailableForm.getByLabel(label('Получатель','Recipient'),{exact:true}).selectOption('personal');
  await expect(save).toBeEnabled();
});

for (const locale of ['ru','en'] as const) test('list and manage owned subscriptions and group delivery limits in '+locale, async ({
  page, browser, baseURL, administrator,
}) => {
  const label = (ru:string,en:string) => locale==='ru' ? ru : en;
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = {name:administrator.name,language:locale,theme:'system',timeZone:'Europe/Athens'};
  expect((await page.request.patch('/api/profile',{headers,data:profile})).status()).toBe(200);
  await page.goto('/admin/filter-subscriptions');
  const title = label('Подписки на фильтры','Filter subscriptions');
  const settings = page.getByRole('form',{name:title});
  const cap = settings.getByLabel(label('Групповых подписок на владельца','Group subscriptions per owner'));
  await expect(cap).not.toHaveValue('');
  await capture(page,'group-delivery-limits',settings,locale,false);
  const original = await cap.inputValue();
  await cap.fill(original === '20' ? '19' : '20');
  await settings.getByRole('button',{name:label('Сохранить','Save')}).click();
  await expect(settings.getByRole('status')).toHaveText(label('Ограничения сохранены.','Limits saved.'));
  await cap.fill(original);
  await settings.getByRole('button',{name:label('Сохранить','Save')}).click();
  await expect(settings.getByRole('button',{name:label('Сохранить','Save')})).toBeDisabled();
  await expect(settings.getByRole('status')).toHaveText(label('Ограничения сохранены.','Limits saved.'));

  const name = label('Закрытая сверка накладных','Restricted shipment review');
  const saved = await page.request.post('/api/query/filters',{headers,data:{name,q:'ORDER BY key',share:{kind:'all'}}});
  expect(saved.status(),await saved.text()).toBe(201);
  const {id:filterId} = await saved.json() as QuerySavedFilter;
  const member = {name:label('Пример Подписчика','Example Subscriber'),email:uniqueEmail('subscription-review'),password:'Receipt-check-680!'};
  const invitation = await page.request.post('/api/invites',{headers,data:{name:member.name,email:member.email}});
  expect(invitation.status(),await invitation.text()).toBe(201);
  const {url} = await invitation.json() as {url:string};
  const context = await browser.newContext({baseURL});
  try {
    const accepted = await context.request.post('/api/invites/accept',{headers,data:{
      token:new URL(url).searchParams.get('token'),password:member.password,
    }});
    expect(accepted.status(),await accepted.text()).toBe(204);
    const memberHeaders = await signIn(context.request,member,baseURL!);
    expect((await context.request.patch('/api/profile',{headers:memberHeaders,data:{...profile,name:member.name}})).status()).toBe(200);
    const collection = '/api/query/filters/'+filterId+'/subscriptions';
    const created = await context.request.post(collection,{headers:memberHeaders,data:{
      recipient:{kind:'personal'},schedule:{kind:'interval',minutes:1440,timeZone:'Europe/Athens'},onlyWhenResults:true,
    }});
    expect(created.status(),await created.text()).toBe(201);

    const subscriber = await context.newPage();
    await subscriber.goto('/search');
    await subscriber.getByRole('button',{name:label('Сохранённые фильтры','Saved filters'),exact:true}).click();
    await subscriber.getByRole('link',{name:label('Мои подписки','My subscriptions')}).click();
    await expect(subscriber.getByRole('navigation',{name:label('Хлебные крошки','Breadcrumbs')})
      .getByText(label('Мои подписки','My subscriptions'),{exact:true})).toBeVisible();
    const main = subscriber.getByTestId('owned-filter-subscriptions');
    const row = main.getByRole('listitem');
    await expect(row.getByRole('link',{name,exact:true})).toBeVisible();
    await expect(main.getByText(label('Групповых рассылок пока нет.','No group digests yet.'))).toBeVisible();
    await capture(subscriber,'owned-active',main,locale,false);

    const setShare = async (kind:'private'|'all') => {
      const shared = await page.request.patch('/api/query/filters/'+filterId,{headers,data:{share:{kind}}});
      expect(shared.status(),await shared.text()).toBe(200);
    };
    await setShare('private');
    await subscriber.reload();
    await expect(row.getByText(label('Фильтр недоступен','Filter unavailable'))).toBeVisible();
    await expect(row.getByText(name,{exact:true})).toHaveCount(0);
    await expect(row.getByRole('button',{name:label('Возобновить','Resume')})).toHaveCount(0);
    await capture(subscriber,'owned-paused',main,locale,false);

    await setShare('all');
    await subscriber.reload();
    await expect(row.getByRole('button',{name:label('Возобновить','Resume')})).toBeEnabled();
    await capture(subscriber,'owned-restored',main,locale,false);
    await row.getByRole('button',{name:label('Возобновить','Resume')}).click();
    await expect(row.getByRole('button',{name:label('Запустить сейчас','Run now')})).toBeEnabled();

    await setShare('private');
    await subscriber.reload();
    await expect(row.getByText(label('Фильтр недоступен','Filter unavailable'))).toBeVisible();
    await row.getByRole('button',{name:label('Удалить','Delete'),exact:true}).click();
    await expect(row.getByRole('button',{name:label('Отмена','Cancel')})).toBeFocused();
    await row.getByRole('button',{name:label('Удалить подписку','Delete subscription')}).click();
    await expect(main.getByText(label('Подписок пока нет','No subscriptions yet'))).toBeVisible();
    await capture(subscriber,'owned-empty',main,locale,false);
  } finally {
    await context.close();
  }
});
