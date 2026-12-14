import type {APIResponse} from '@playwright/test';
import type {CustomFieldDefinition, IssueOptions, Project} from '../packages/shared/src';
import {expect,projectKey,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

async function body<T>(response: Promise<APIResponse>, status: number) {
  const result = await response;
  const raw = await result.text();
  expect(result.status(),raw).toBe(status);
  return (raw ? JSON.parse(raw) : undefined) as T;
}

test('the optimizer names readable dependencies and narrows a populated global context',
  {tag:'@fixture:webhook-receiver'}, async ({page,baseURL,administrator}) => {
  test.setTimeout(180_000);
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = (language:'ru'|'en') => body(page.request.patch('/api/profile',{headers,data:{
    name:administrator.name,theme:'system',language,
  }}),200);
  const tag = uniqueTag();
  const project = await body<Project>(page.request.post('/api/projects',{headers,data:{
    key:projectKey('OP'),name:'Складские операции '+tag,
  }}),201);
  const options = await body<IssueOptions>(page.request.get('/api/projects/'+project.id+'/issue-options'),200);
  const usedName = 'Номер складского акта '+tag;
  const dependentName = 'Внешняя накладная '+tag;
  const filterName = 'Проверка поставок '+tag;
  const hookName = 'Уведомление о поставке '+tag;
  const ruleName = 'Проверка маршрута '+tag;
  const createField = (name:string, extra:Record<string,unknown> = {}) => body<CustomFieldDefinition>(
    page.request.post('/api/custom-fields',{headers,data:{name,kind:'text',...extra}}),201);
  const usage = await createField(usedName,{typeIds:[options.types[0]!.id]});
  const dependent = await createField(dependentName,{typeIds:[options.types[0]!.id]});
  const filter = await body<{id:string}>(page.request.post('/api/query/filters',{headers,data:{
    name:filterName,q:'"'+dependentName+'" IS NOT EMPTY',
  }}),201);
  await body(page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{
    title:'Сверить складской акт',typeId:options.types[0]!.id,extensions:{customFields:{[usage.id]:'Акт № 31'}},
  }}),201);
  const webhooks = '/api/projects/'+project.id+'/webhooks';
  const rules = '/api/projects/'+project.id+'/automation/rules';
  const q = '"'+dependentName+'" IS NOT EMPTY';
  const {item:hook} = await body<{item:{id:string}}>(page.request.post(webhooks,{headers,data:{
    name:hookName,url:'http://webhook-receiver:3005',events:['issue.created'],tql:q,enabled:false,
  }}),201);
  const rule = await body<{id:string}>(page.request.post(rules,{headers,data:{
    name:ruleName,enabled:false,trigger:{kind:'manual',inputs:[]},steps:[{kind:'lookupIssues',query:q}],
  }}),201);
  const screen = '/admin/settings?section=configuration';
  try {
    for (const language of ['ru','en'] as const) {
      await profile(language);
      await page.goto(screen);
      await page.getByRole('searchbox').fill(tag);
      await page.getByRole('button',{name:language==='ru' ? 'Найти' : 'Search',exact:true}).click();
      const used = page.getByRole('row').filter({hasText:usedName});
      const linked = page.getByRole('row').filter({hasText:dependentName});
      const references = linked.getByRole('button',{name:language==='ru' ? 'Зависимости (3)' : 'Dependencies (3)'});
      await expect(references).toBeVisible();
      await expect(linked.getByRole('button',{name:language==='ru' ? 'Удалить поле' : 'Delete field'})).toHaveCount(0);
      const narrow = used.getByRole('button',{name:language==='ru' ? 'Сузить контекст' : 'Narrow context'});
      await expect(narrow).toBeVisible();
      await captureScreen(page,'field-optimizer-screens','inventory',undefined,undefined,language);
      await references.focus();
      await page.keyboard.press('Enter');
      const dependencyDialog = page.getByRole('dialog');
      await expect(dependencyDialog.getByRole('link',{name:filterName})).toHaveAttribute('href','/search/filters/'+filter.id);
      await expect(dependencyDialog.getByText(hookName,{exact:true})).toBeVisible();
      await expect(dependencyDialog.getByText(ruleName,{exact:true})).toBeVisible();
      await expect(dependencyDialog.getByText(language==='ru' ? 'Подписка вебхука' : 'Webhook subscription',{exact:true})).toBeVisible();
      await expect(dependencyDialog.getByText(language==='ru' ? 'Правило автоматизации' : 'Automation rule',{exact:true})).toBeVisible();
      await captureScreen(page,'field-optimizer-screens','dependencies',undefined,undefined,language);
      await page.keyboard.press('Escape');
      await expect(references).toBeFocused();
      await narrow.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('button',{name:language==='ru' ? 'Отмена' : 'Cancel'})).toBeFocused();
      await captureScreen(page,'field-optimizer-screens','narrow',undefined,undefined,language);
      if (language==='en') {
        await dialog.getByRole('button',{name:'Narrow context'}).click();
        await expect(page.getByText('Field context narrowed.',{exact:true})).toBeVisible();
      } else await page.keyboard.press('Escape');
    }
    const fields = await body<{items:CustomFieldDefinition[]}>(page.request.get('/api/custom-fields?limit=100'),200);
    expect(fields.items.find(({id}) => id===usage.id)?.projectIds).toEqual([project.id]);
  } finally {
    await body(page.request.delete(webhooks+'/'+hook.id,{headers}),204);
    await body(page.request.delete(rules+'/'+rule.id,{headers}),204);
    await body(page.request.delete('/api/query/filters/'+filter.id,{headers}),204);
    await body(page.request.delete('/api/custom-fields/'+dependent.id,{headers}),204);
    await profile('ru');
  }
});
