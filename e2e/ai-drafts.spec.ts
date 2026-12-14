import type {APIResponse,Page} from '@playwright/test';
import type {AiSettings,AutomationRule,Dashboard,Issue,Project} from '../packages/shared/src';
import {expect,projectKey,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

async function body<T>(response:Promise<APIResponse>,status=200) {
  const result=await response;
  expect(result.status(),await result.text()).toBe(status);
  return result.json() as Promise<T>;
}

function capture(page:Page,screen:string) {
  return captureScreen(page,'ai-drafts-screens',screen);
}

test.use({actionTimeout:12000});

test('AI drafts flow through review, keep rules disabled and add selected work to the backlog',{tag: '@fixture:ai-fixture'}, async ({page,administrator,baseURL})=>{
  test.setTimeout(120_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).toBeOK();
  const settings='/api/admin/ai';
  const previous=await body<AiSettings>(page.request.get(settings));
  const project=await body<Project>(page.request.post('/api/projects',{headers,data:{key:projectKey('AI'),name:'Учёт поставок на складе'}}),201);
  const route='/projects/'+project.id;
  const issues='/api'+route+'/issues';
  const rules='/api'+route+'/automation/rules';
  await body<Issue>(page.request.post(issues,{headers,data:{title:'Согласовать приёмку в пятницу'}}),201);
  try {
    await body(page.request.put(settings,{headers,data:{
      version:previous.version,enabled:true,features:['automationDraft','projectInsights','backlogDraft'],
      provider:'openai',endpoint:'http://ai-fixture:8058/browser-drafts-'+uniqueTag()+'/v1',model:'taskcup-demo',
      embeddingModel:null,apiKey:'test-taskcup-provider-secret',monthlyUserCredits:20,monthlySiteCredits:500,
    }}));
    await test.step('review a rule in the real editor and save explicitly',async()=>{
      await page.goto(route+'/settings/automation');
      await page.getByRole('button',{name:'Создать правило',exact:true}).press('Enter');
      await page.getByRole('button',{name:'Правило из текста'}).press('Enter');
      await page.getByLabel('Что должно делать правило?').fill('Попроси сверить накладную в каждой новой задаче.');
      await page.getByRole('button',{name:'Подготовить черновик'}).press('Enter');
      await page.getByRole('button',{name:'Проверить в редакторе'}).press('Enter');
      await expect(page.getByLabel('Название правила',{exact:true})).toHaveValue('Проверить новую накладную');
      expect((await body<{items:AutomationRule[]}>(page.request.get(rules))).items).toHaveLength(0);
      await capture(page,'automation-rule');
      await page.getByRole('button',{name:'Сохранить выключенным'}).press('Enter');
      await expect.poll(async()=>(await body<{items:AutomationRule[]}>(page.request.get(rules))).items[0]?.enabled).toBe(false);
    });
    await test.step('draw visible project work by status',async()=>{
      await page.goto(route);
      const insights=page.getByRole('region',{name:'Сводка проекта с ИИ'});
      await insights.getByLabel('Вопрос о задачах проекта (необязательно)').fill('Сгруппируй задачи по статусам.');
      await insights.getByRole('button',{name:'Сформировать сводку'}).press('Enter');
      await expect(insights.getByText('Распределение задач по статусам')).toBeVisible();
      await expect(insights.getByText('1',{exact:true})).toBeVisible();
      await expect(insights.getByText(/Снимок на/)).toBeVisible();
      await capture(page,'project-insights');
    });
    await test.step('select and edit backlog drafts without writing until confirmation',async()=>{
      const action=page.getByRole('button',{name:'Задачи из спецификации'});
      await action.press('Enter');
      const dialog=page.getByRole('dialog',{name:'Задачи из спецификации'});
      await expect(dialog.getByLabel('Текст спецификации')).toBeFocused();
      await dialog.getByLabel('Текст спецификации').fill('Нужно вести учёт накладных и остатков при приёмке тары.');
      await dialog.getByRole('button',{name:'Предложить задачи'}).press('Enter');
      const review=dialog.getByRole('heading',{name:'Проверьте предложенные задачи'});
      await expect(review).toBeFocused();
      expect((await body<{items:Issue[]}>(page.request.get(issues))).items).toHaveLength(1);
      await dialog.getByRole('checkbox',{name:/Согласовать приёмку/}).uncheck();
      await dialog.getByRole('textbox',{name:'Заголовок'}).nth(1).fill('Сверить накладные перемещения тары');
      await capture(page,'backlog-review');
      await dialog.getByRole('button',{name:'Создать выбранные задачи (2)'}).press('Enter');
      await expect(dialog.getByRole('heading',{name:'Задачи добавлены в бэклог (2)'})).toBeFocused();
      await expect(dialog.getByRole('link',{name:/Сверить накладные перемещения тары/})).toBeVisible();
      await dialog.getByRole('button',{name:'Готово'}).press('Enter');
      await expect(action).toBeFocused();
      expect((await body<{items:Issue[]}>(page.request.get(issues))).items).toHaveLength(3);
    });
    await test.step('generate, review and reposition a regular dashboard chart',async()=>{
      const dashboard=await body<Dashboard>(page.request.post('/api/dashboards',{headers,data:{
        name:'Поставка на склад',columns:2,share:{kind:'private'},
      }}),201);
      const path='/dashboards/'+dashboard.id;
      await page.goto(path);
      await page.getByRole('button',{name:'Настроить',exact:true}).press('Enter');
      await page.getByRole('button',{name:'Добавить виджет',exact:true}).press('Enter');
      const editor=page.getByRole('dialog',{name:'Добавить виджет'});
      await editor.getByRole('button',{name:'График из текста'}).press('Enter');
      await editor.getByLabel('Проект для графика').selectOption({label:project.name});
      await editor.getByLabel('Что показать на графике?').fill('Распределение задач по статусам за последнюю неделю');
      await editor.getByRole('button',{name:'Подготовить график'}).press('Enter');
      await editor.getByRole('button',{name:'Проверить настройки графика'}).press('Enter');
      await expect(editor.getByLabel('Тип виджета')).toHaveValue('distribution');
      await expect(editor.locator('textarea')).toHaveValue(/created >= -7d/);
      await capture(page,'dashboard-chart-review');
      await editor.getByRole('button',{name:'Добавить виджет',exact:true}).press('Enter');
      await expect(editor).toBeHidden();
      expect((await body<Dashboard>(page.request.get('/api'+path))).widgets).toEqual([]);
      const moveChart=page.getByLabel('Переместить «Распределение по полю»');
      await moveChart.press('Enter');
      await page.getByRole('button',{name:'Вправо',exact:true}).press('Enter');
      await expect(moveChart).toBeFocused();
      await page.getByRole('button',{name:'Сохранить изменения',exact:true}).press('Enter');
      await expect.poll(async()=>(await body<Dashboard>(page.request.get('/api'+path))).widgets[0]?.column).toBe(1);
      await expect(page.getByText('К выполнению',{exact:true})).toBeVisible();
      await capture(page,'dashboard-chart');
    });
  } finally {
    const current=await body<AiSettings>(page.request.get(settings));
    const {keyConfigured:_key,embeddingKeyConfigured:_embedding,...old}=previous;
    await body(page.request.put(settings,{headers,data:{...old,version:current.version,apiKey:null,embeddingApiKey:null}}));
  }
});
