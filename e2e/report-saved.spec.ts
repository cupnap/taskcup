import {randomUUID} from 'node:crypto';
import type {Issue,Project} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale:'ru-RU',timezoneId:'UTC'});

test('project admin builds a custom report, resizes and reorders widgets from the keyboard', async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const created = await page.request.post('/api/projects',{
    headers,data:{name:'Планирование поставок',key:projectKey('WMSWHS')},
  });
  expect(created.status()).toBe(201);
  const project = await created.json() as Project;
  const path = '/projects/'+project.id;
  const issue = await page.request.post('/api'+path+'/issues',{
    headers,data:{title:'Проверить ведомость отгрузок распределительного центра'},
  });
  expect(issue.status()).toBe(201);
  const {key} = await issue.json() as Issue;
  await page.goto(path+'/reports?kind=saved');
  await expect(page.getByText('В проекте пока нет пользовательских отчётов.')).toBeVisible();
  await page.getByRole('button',{name:'Создать отчёт',exact:true}).press('Enter');
  const name = page.getByRole('textbox',{name:'Название отчёта'});
  await expect(name).toBeFocused();
  await name.fill('Сводка распределительного центра');
  await page.getByRole('button',{name:'Добавить виджет'}).press('Enter');
  await page.getByRole('button',{name:'Добавить виджет'}).press('Enter');
  const cards = page.locator('.saved-report-grid > section');
  await cards.nth(0).getByLabel('Тип виджета').selectOption('results');
  await cards.nth(0).getByLabel('Ширина виджета').selectOption('full');
  await cards.nth(1).getByLabel('Вид диаграммы').selectOption('donut');
  await cards.nth(1).getByRole('button',{name:'Переместить выше'}).press('Enter');
  await expect(cards.first().getByRole('heading')).toHaveText('Распределение задач');
  await expect(cards.last()).toHaveAttribute('data-width','full');
  await expect(cards.first().getByRole('button',{name:'Переместить выше'})).toBeFocused();
  await captureScreen(page,'report-saved','builder');
  await page.getByRole('button',{name:'Сохранить изменения'}).press('Enter');
  const table = page.getByRole('table',{name:'Список задач'});
  await expect(table).toBeVisible();
  await expect(page.getByText('Проверить ведомость отгрузок распределительного центра',{exact:true})).toBeVisible();
  await captureScreen(page,'report-saved','view',undefined,async () => {
    const link = table.getByRole('link',{name:key,exact:true});
    await expect(link).toBeVisible();
    const lines = await link.evaluate(element => {
      const content = document.createRange();
      content.selectNodeContents(element);
      return content.getClientRects().length;
    });
    expect(lines,'Issue keys fit on one line').toBe(1);
    const {scrollWidth, clientWidth} = await table.evaluate(element => {
      const frame = element.parentElement!;
      return {scrollWidth: frame.scrollWidth, clientWidth: frame.clientWidth};
    });
    expect(scrollWidth,'All result columns fit inside the widget').toBeLessThanOrEqual(clientWidth + 1);
  });
  await page.reload();
  await expect(page.getByRole('table',{name:'Список задач'})).toBeVisible();
  await expect(page.getByRole('combobox',{name:'Пользовательский отчёт'}).locator('option:checked'))
    .toHaveText('Сводка распределительного центра');
  await expect(cards.first().getByRole('heading')).toHaveText('Распределение задач');
  await expect(cards.last()).toHaveAttribute('data-width','full');
  await page.getByRole('button',{name:'Удалить отчёт',exact:true}).press('Enter');
  await page.getByRole('dialog').getByRole('button',{name:'Удалить отчёт',exact:true}).press('Enter');
  await expect(page.getByText('В проекте пока нет пользовательских отчётов.')).toBeVisible();
});

test('an open custom report removes filter results when the filter owner withdraws access', async ({
  page,browser,baseURL,administrator,
}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const project = await page.request.post('/api/projects',{
    headers,data:{name:'Приёмка поставок',key:projectKey('DEL')},
  });
  expect(project.status(),await project.text()).toBe(201);
  const {id:projectId,key} = await project.json() as Project;
  const path = '/projects/'+projectId;
  const title = 'Проверить накладную терминала';
  const issue = await page.request.post('/api'+path+'/issues',{headers,data:{title}});
  expect(issue.status(),await issue.text()).toBe(201);
  const viewer = {name:'Пример Читателя Отчёта',email:uniqueEmail('report-viewer'),password:'Длинный-Пароль-Логистика-543'};
  const invited = await page.request.post('/api/invites',{headers,data:{name:viewer.name,email:viewer.email}});
  expect(invited.status(),await invited.text()).toBe(201);
  const {url,userId} = await invited.json() as {url:string;userId:string};
  const viewerContext = await browser.newContext({baseURL,locale:'ru-RU'});
  try {
    const accepted = await viewerContext.request.post('/api/invites/accept',{
      headers,data:{token:new URL(url).searchParams.get('token'),password:viewer.password},
    });
    expect(accepted.status(),await accepted.text()).toBe(204);
    const membership = await page.request.post('/api'+path+'/members',{headers,data:{userId,role:'viewer'}});
    expect(membership.status(),await membership.text()).toBe(201);
    await signIn(viewerContext.request,viewer,baseURL!);
    const share = {kind:'project',id:projectId};
    const filter = await page.request.post('/api/query/filters',{
      headers,data:{name:'Накладные терминала',q:'project = '+key,share},
    });
    expect(filter.status(),await filter.text()).toBe(201);
    const {id:filterId} = await filter.json() as {id:string};
    const saved = await page.request.post('/api'+path+'/reports/saved',{
      headers,data:{name:'Накладные на проверке',layout:{widgets:[
        {id:randomUUID(),name:'Заявки на приёмку',width:'full',kind:'results',pageSize:10,source:{kind:'filter',id:filterId}},
        {id:randomUUID(),name:'Накладные из вложенного фильтра',width:'full',kind:'results',pageSize:10,
          source:{kind:'tql',q:'filter = '+filterId}},
      ]}},
    });
    expect(saved.status(),await saved.text()).toBe(201);
    const {id:reportId} = await saved.json() as {id:string};
    const open = await viewerContext.newPage();
    const signals: string[] = [];
    open.on('websocket',socket => {
      if (!socket.url().includes('/socket.io/')) return;
      socket.on('framereceived',({payload}) => {
        const frame = String(payload);
        if (frame.includes('"report.filters.changed"')) signals.push(frame);
      });
    });
    const live = await projectEvents(open,path+'/reports?kind=saved&report='+reportId);
    const widget = (name: string) => open.getByRole('region',{name,exact:true}).filter({
      has:open.getByRole('heading',{name,exact:true}),
    });
    const direct = widget('Заявки на приёмку');
    const tql = widget('Накладные из вложенного фильтра');
    await expect(direct.getByText(title,{exact:true})).toBeVisible();
    await expect(tql.getByText(title,{exact:true})).toBeVisible();

    const changeShare = async (sharing: object) => {
      const response = await page.request.patch('/api/query/filters/'+filterId,{headers,data:{share:sharing}});
      expect(response.status(),await response.text()).toBe(200);
    };
    await changeShare({kind:'private'});
    await expect(direct.getByRole('alert')).toHaveText('Запись не найдена или недоступна.');
    await expect(tql.getByRole('alert')).toBeVisible();
    await expect(open.getByText(title,{exact:true})).toHaveCount(0);
    await captureScreen(open,'report-saved','filter-unavailable');

    const observed = signals.length;
    const privateUpdate = await page.request.patch('/api/query/filters/'+filterId,{
      headers,data:{name:'Внутреннее название фильтра'},
    });
    expect(privateUpdate.status(),await privateUpdate.text()).toBe(200);
    // The following project event proves the gateway finished the preceding filter update.
    const laterIssue = await page.request.post('/api'+path+'/issues',{headers,data:{title:'Добавить новую накладную'}});
    expect(laterIssue.status(),await laterIssue.text()).toBe(201);
    await live.delivered('issue.created',[(await laterIssue.json() as Issue).id]);
    expect(signals).toHaveLength(observed);

    await changeShare(share);
    await expect(direct.getByText(title,{exact:true})).toBeVisible();
    await expect(tql.getByText(title,{exact:true})).toBeVisible();
    await expect(direct.getByRole('alert')).toHaveCount(0);
    await expect(tql.getByRole('alert')).toHaveCount(0);
    expect(signals.length).toBeGreaterThan(observed);
    expect(signals.every(frame => !frame.includes(filterId))).toBe(true);
  } finally {
    await viewerContext.close();
  }
});
