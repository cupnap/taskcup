import {test, expect, projectKey, signIn} from './fixtures';
import {captureScreen} from './screen-audit';
import type {Page} from '@playwright/test';
import type {AutomationRun, Page as ResultPage} from '../packages/shared/src';

async function capture(page:Page, name:string) {
  for (const [variant, result] of Object.entries(await captureScreen(page,'automation',name)))
    expect(result.truncated, name+' '+variant).toEqual([]);
}

test('закрытый комментарий объяснён у триггера и в журнале запусков',async({administrator,page,baseURL})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('PCR'),name:'Сверка приёмки'}});
  expect(project.status()).toBe(201);
  const {id}=await project.json() as {id:string};
  const settings='/projects/'+id+'/settings/automation';
  await page.goto(settings);
  await page.getByRole('button',{name:'Создать правило'}).press('Enter');
  const checkbox=page.getByRole('checkbox',{name:'Добавлен комментарий',exact:true});
  const warning=page.getByText(/^Правила по закрытым комментариям/);
  await expect(warning).toBeVisible();
  await expect(checkbox).toHaveAccessibleDescription(await warning.innerText());
  await checkbox.press('Space');
  await expect(checkbox).toBeChecked();
  await capture(page,'restricted-comment-trigger');

  const rule=await page.request.post('/api/projects/'+id+'/automation/rules',{headers,data:{
    name:'Ответ о сверке',actorMode:'automation',trigger:{kind:'events',events:['issue.commented']},
    steps:[{kind:'comment',body:'Проверено'}],
  }});
  expect(rule.status(),await rule.text()).toBe(201);
  const {id:ruleId}=await rule.json() as {id:string};
  const issue=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:'Сверить возврат поставщику'}});
  expect(issue.status()).toBe(201);
  const {key}=await issue.json() as {key:string};
  const comment=await page.request.post('/api/issues/'+key+'/comments',{headers,data:{
    body:'Закрытая ставка за разгрузку',visibility:{type:'internal'},
  }});
  expect(comment.status()).toBe(201);
  await expect.poll(async()=>{
    const journal=await page.request.get('/api/projects/'+id+'/automation/rules/'+ruleId+'/runs',{headers});
    if (!journal.ok()) return {http:journal.status()};
    const {items}=await journal.json() as ResultPage<AutomationRun>;
    return {http:journal.status(), runs:items.map(({status,code})=>({status,code}))};
  },{message:'The restricted comment must produce one skipped run for the rule'}).toEqual({
    http:200, runs:[{status:'skipped',code:'AUTOMATION_COMMENT_UNAVAILABLE'}],
  });
  await page.goto(settings);
  await page.getByRole('button',{name:'Журнал правила «Ответ о сверке»'}).press('Enter');
  const run=page.locator('.automation-run').filter({hasText:'Пропущено'});
  await expect(run).toBeVisible();
  await run.locator('summary').press('Enter');
  await expect(run.getByText('Запуск пропущен. Исходный комментарий недоступен исполнителю или владельцу правила.')).toBeVisible();
  await expect(run).not.toContainText('Закрытая ставка за разгрузку');
  await capture(page,'restricted-comment-journal');
});

test('настройки проекта, ручной запуск с данными, журнал и месячное использование',async({administrator,page,baseURL})=>{
  test.setTimeout(180_000);
  page.setDefaultTimeout(10_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  const created=await page.request.post('/api/projects',{headers,data:{key:projectKey('AUT'),name:'Диспетчерская служба'}});
  expect(created.status()).toBe(201);
  const {id}=await created.json() as {id:string};
  await page.goto('/projects/'+id+'/settings');
  await page.locator('#project-settings-nav').getByRole('link',{name:'Автоматизация'}).click();
  await expect(page.getByText('Правил пока нет')).toBeVisible();
  await page.getByRole('button',{name:'Создать правило'}).press('Enter');
  await expect(page.getByLabel('Название правила')).toBeFocused();
  await page.getByLabel('Название правила').fill('Проверить интервал доставки');
  await page.getByLabel('Способ запуска').selectOption('manual');
  await page.getByRole('button',{name:'Добавить поле ввода'}).click();
  await page.getByLabel('Название поля').fill('Интервал доставки');
  await page.getByLabel('Ключ поля').fill('window');
  await page.getByLabel('Комментарий', {exact:true}).fill('Проверен интервал {{inputs.window}}');
  await page.getByText('Область действия и участники',{exact:true}).click();
  await page.getByLabel('Исполнитель правила',{exact:true}).selectOption('automation');
  await expect(page.getByText(/Назначьте роль учётной записи/)).toBeVisible();
  const chaining=page.getByLabel('Разрешить запуск действиями других правил');
  await expect(chaining).not.toBeChecked();
  await chaining.check();
  await capture(page,'editor');
  const saved=page.waitForResponse(r=>r.url().endsWith('/automation/rules')&&r.request().method()==='POST');
  await page.getByRole('button',{name:'Сохранить правило'}).click();
  await expect(page.getByRole('button',{name:'Проверить интервал доставки',exact:true})).toBeVisible();
  const rule=await (await saved).json() as {actorId:string;allowRuleTrigger:boolean};
  expect(rule.allowRuleTrigger).toBe(true);
  const membership=await page.request.post('/api/projects/'+id+'/members',{headers,data:{userId:rule.actorId,role:'member'}});
  expect(membership.status(),await membership.text()).toBe(201);
  await capture(page,'project-rules');
  const issue=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:'Уточнить время доставки'}});
  expect(issue.status()).toBe(201);
  const {key}=await issue.json() as {key:string};
  await page.goto('/browse/'+key);
  await page.getByRole('button',{name:'Запустить правило'}).click();
  const dialog=page.getByRole('dialog',{name:'Запустить правило'});
  await dialog.getByLabel('Интервал доставки').fill('утром');
  await capture(page,'manual');
  await dialog.getByRole('button',{name:'Запустить',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Проверен интервал утром',{exact:true})).toBeVisible({timeout:25_000});
  await page.goto('/projects/'+id+'/settings/automation');
  await page.getByRole('button',{name:'Журнал правила «Проверить интервал доставки»'}).click();
  await expect(page.getByText('Успешно',{exact:true})).toBeVisible();
  const summary=page.locator('.automation-run summary').first();
  await summary.press('Enter');
  const details=page.locator('.automation-run-details');
  await expect(details.getByText('Добавить комментарий',{exact:false})).toBeVisible();
  await expect(summary).toBeFocused();
  const ring=await summary.evaluate(element=>{
    const {outlineWidth,outlineOffset}=getComputedStyle(element);
    const width=parseFloat(outlineWidth);
    return {width,bottom:element.getBoundingClientRect().bottom+width+parseFloat(outlineOffset)};
  });
  const issueLink=await details.getByRole('link',{name:key,exact:true}).first().boundingBox();
  expect(issueLink).not.toBeNull();
  expect(ring.width).toBeGreaterThan(0);
  expect(ring.bottom,'Контур фокуса не должен перекрывать ссылку на задачу').toBeLessThanOrEqual(issueLink!.y);
  await capture(page,'rule-runs');
  await page.goto('/admin/automation');
  await expect(page.getByRole('heading',{name:'Автоматизация'})).toBeVisible();
  await capture(page,'global-rules');
  await page.getByRole('button',{name:'Журнал запусков',exact:true}).click();
  await expect(page.getByText('Успешно',{exact:true})).toBeVisible();
  await capture(page,'global-runs');
  await page.getByRole('button',{name:'Использование',exact:true}).click();
  const executions=page.locator('.automation-metrics > div').filter({has:page.getByText('Запуски',{exact:true})}).locator('dd');
  await expect(executions).toHaveText(/[1-9]/);
  await capture(page,'usage');
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  await page.reload();
  await expect(page.getByRole('heading',{name:'Automation',exact:true})).toBeVisible();
});

test('системный администратор собирает ветвление для нескольких проектов и редактирует правило с клавиатуры',async({administrator,page,baseURL})=>{
  test.setTimeout(90_000);
  page.setDefaultTimeout(10_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  const names=['Курьерская доставка','Межгород'];
  for(const name of names) expect((await page.request.post('/api/projects',{headers,data:{key:projectKey('CFG'),name}})).status()).toBe(201);
  await page.goto('/admin/automation');
  await page.getByRole('button',{name:'Создать правило'}).click();
  await page.getByLabel('Название правила').fill('Оповещение для ночной смены');
  await page.getByText('Область действия и участники',{exact:true}).click();
  await page.getByLabel('Область действия',{exact:true}).selectOption('projects');
  for(const name of names) {
    const select=page.getByLabel('Выбранные проекты',{exact:true});
    const id=await select.locator('option').filter({hasText:name}).getAttribute('value');
    await select.selectOption(id!);
  }
  await page.getByLabel('Изменён статус', {exact: true}).check();
  await page.getByLabel('Тип шага').selectOption('lookupIssues');
  await page.getByLabel('Запрос TQL').fill('summary ~ "ночная"');
  await expect(page.getByText(/lookupIssues/)).toBeVisible();
  await capture(page,'lookup-editor');
  await page.getByLabel('Тип шага').selectOption('if');
  await page.getByLabel('Вид условия').selectOption('user');
  await page.getByLabel('Категория участника').selectOption('role');
  await page.getByLabel('Роль проекта',{exact:true}).selectOption('member');
  await page.getByRole('button',{name:'Добавить шаг'}).click();
  const next=page.getByRole('group',{name:'Шаг 2',exact:true});
  await next.getByLabel('Выполнять внутри').selectOption('0');
  await next.getByLabel('Ветвь условия').selectOption('else');
  await next.getByLabel('Комментарий',{exact:true}).fill('Уточните ответственного за ночную смену');
  await page.getByRole('button',{name:'Сохранить правило'}).click();
  const name=page.getByRole('button',{name:'Оповещение для ночной смены',exact:true});
  await expect(name).toBeVisible();
  await name.press('Enter');
  await expect(page.getByLabel('Название правила')).toBeFocused();
  await expect(page.getByLabel('Ветвь условия')).toHaveValue('else');
  await expect(page.getByLabel('Роль проекта',{exact:true})).toHaveValue('member');
  await page.getByLabel('Включить правило').uncheck();
  await capture(page,'branch-editor');
  await page.getByRole('button',{name:'Сохранить правило'}).click();
  await expect(name).toBeFocused();
  await page.getByRole('button',{name:'Удалить правило «Оповещение для ночной смены»?'}).click();
  const dialog=page.getByRole('dialog');
  await expect(dialog.getByRole('button',{name:'Отмена'})).toBeFocused();
  await capture(page,'delete');
  await dialog.getByRole('button',{name:'Удалить',exact:true}).click();
  await expect(name).toHaveCount(0);
});
