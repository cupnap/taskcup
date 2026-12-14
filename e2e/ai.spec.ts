import {randomUUID} from 'node:crypto';
import type {APIResponse,Page} from '@playwright/test';
import type {AiSettings,Issue,Project,ReleaseVersion,ScreenAssignment} from '../packages/shared/src';
import {expect,projectKey,signIn,test,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

const preview='Согласованный черновик. Проверьте детали перед сохранением.';
const settingsPath='/api/admin/ai';
const allFeatures=['description','summary','tql','breakdown','definition','releaseNotes','similar','relatedResources','search',
  'chat','agent','automationDraft','projectInsights','backlogDraft','semanticSearch'] as const;

test.use({actionTimeout:12000});

async function body<T>(response:Promise<APIResponse>,status=200) {
  const result=await response;
  expect(result.status(),await result.text()).toBe(status);
  return result.json() as Promise<T>;
}

async function capture(page:Page,name:string) {
  await captureScreen(page,'ai-screens',name,undefined,async()=>{
    await page.evaluate(()=>window.scrollTo(0,0));
  });
}

test('AI configuration, reviewable issue drafts, search and release notes work by keyboard',{tag:'@fixture:ai-fixture'},async ({page,baseURL,administrator})=>{
  test.setTimeout(180_000);
  const headers=await signIn(page.request,administrator,baseURL!);
  await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).toBeOK();
  const initial=await body<AiSettings>(page.request.get(settingsPath));
  const project=await body<Project>(page.request.post('/api/projects',{headers,data:{key:projectKey('AI'),name:'Доставка на северный терминал'}}),201);
  const list='/api/projects/'+project.id;
  const version=await body<ReleaseVersion>(page.request.post(list+'/versions',{headers,data:{name:'Весенняя поставка'}}),201);
  const issue=await body<Issue>(page.request.post(list+'/issues',{headers,data:{
    title:'Проверить сроки поставки',description:'Сверить документы и согласовать приёмку груза.',
    extensions:{fixVersions:[version.id]},
  }}),201);
  const similar=await body<Issue>(page.request.post(list+'/issues',{headers,data:{
    title:'Проверить сроки поставки на склад',description:'Подготовить документы для поставки.',
  }}),201);
  await body(page.request.post('/api/issues/'+issue.key+'/remote-links',{headers,data:{
    object:{title:'Порядок приёмки поставки',url:'https://warehouse.example.test/acceptance',summary:'Проверка накладных'},
  }}),201);
  const errors:string[]=[];
  page.on('pageerror',error=>errors.push(error.message));
  try {
    await test.step('configure provider and feature limits without returning the key',async()=>{
      await page.goto('/admin/ai');
      await expect(page.getByRole('heading',{name:'Искусственный интеллект',exact:true})).toBeVisible();
      await page.getByLabel('Включить функции ИИ').check();
      await page.getByLabel('Провайдер',{exact:true}).selectOption('openai');
      await page.getByLabel('Базовый URL').fill('http://ai-fixture:8058/browser-'+uniqueTag()+'/v1');
      await page.getByLabel('Модель для текста').fill('taskcup-demo');
      await page.getByLabel('Модель для поиска похожих задач').fill('taskcup-embed');
      await page.getByLabel('Ключ API').fill('test-taskcup-provider-secret');
      const features=page.getByRole('group',{name:'Возможности'});
      await expect(features.getByRole('checkbox')).toHaveCount(allFeatures.length);
      for (const checkbox of await features.getByRole('checkbox').all()) await checkbox.check();
      await page.getByRole('button',{name:'Сохранить изменения'}).press('Enter');
      await expect(page.getByText('Изменения сохранены')).toBeVisible();
      await expect(page.getByLabel('Ключ API')).toHaveValue('');
      await expect(page.getByText('Ключ сохранён')).toBeVisible();
      expect(JSON.stringify(await body<AiSettings>(page.request.get(settingsPath)))).not.toContain('test-taskcup-provider-secret');
      await capture(page,'admin');
    });
    await test.step('review issue summaries, work breakdown, definitions and similar work',async()=>{
      await page.goto('/browse/'+issue.key);
      const open=page.getByRole('button',{name:'Помощник ИИ',exact:true});
      await open.press('Enter');
      const dialog=page.getByRole('dialog',{name:'Помощник ИИ'});
      const picker=dialog.getByLabel('Действие');
      await expect(picker).toBeFocused();
      await dialog.getByRole('button',{name:'Составить сводку'}).press('Enter');
      await expect(dialog.getByText(preview,{exact:true})).toBeVisible();
      await capture(page,'issue-summary');
      await picker.selectOption('breakdown');
      await dialog.getByRole('button',{name:'Предложить подзадачи'}).press('Enter');
      await expect(dialog.getByText('Проверить миграцию',{exact:true})).toBeVisible();
      await capture(page,'issue-breakdown');
      await picker.selectOption('definition');
      await dialog.getByLabel('Термин').fill('Экспоненциальная задержка');
      await dialog.getByRole('button',{name:'Объяснить термин'}).press('Enter');
      await expect(dialog.getByText(preview,{exact:true})).toBeVisible();
      await capture(page,'issue-definition');
      await picker.selectOption('similar');
      await dialog.getByRole('button',{name:'Найти похожие задачи'}).press('Enter');
      await expect(dialog.getByRole('link',{name:new RegExp(similar.key)})).toBeVisible();
      await capture(page,'issue-similar');
      await picker.selectOption('relatedResources');
      await expect(dialog.getByRole('link',{name:'Порядок приёмки поставки'})).toHaveAttribute('href','https://warehouse.example.test/acceptance');
      await capture(page,'issue-related');
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(open).toBeFocused();
    });
    await test.step('insert the result into the description draft and save through the issue editor',async()=>{
      await page.getByRole('button',{name:'Изменить поле «Описание»'}).press('Enter');
      const section=page.locator('.issue-description');
      await section.getByRole('button',{name:'ИИ для описания'}).press('Enter');
      await section.getByLabel('Как изменить описание').selectOption('concise');
      await section.getByRole('button',{name:'Подготовить текст'}).press('Enter');
      await expect(section.getByText(preview,{exact:true})).toBeVisible();
      await capture(page,'description');
      const issuePath='/api/issues/'+issue.key;
      expect((await body<Issue>(page.request.get(issuePath))).description).not.toContain(preview);
      await section.getByRole('button',{name:'Перенести в редактор'}).press('Enter');
      await expect(section.getByRole('textbox',{name:'Описание'})).toContainText(preview);
      await section.getByRole('button',{name:'Сохранить',exact:true}).click();
      await expect.poll(async()=>(await body<Issue>(page.request.get(issuePath))).description).toContain(preview);
      const suffix=uniqueTag();
      const screen=await body<{id:string}>(page.request.post('/api/admin/screens/screens',{headers,data:{
        name:'Описание поставки '+suffix,description:'',
        tabs:[{id:randomUUID(),name:'Основное',fields:['title','description']}],required:[],
      }}),201);
      const operations=await body<{id:string}>(page.request.post('/api/admin/screens/screen-schemes',{headers,data:{
        name:'Редактирование поставки '+suffix,description:'',defaultScreenId:screen.id,editScreenId:screen.id,
      }}),201);
      const scheme=await body<{id:string}>(page.request.post('/api/admin/screens/type-screen-schemes',{headers,data:{
        name:'Схема поставки '+suffix,description:'',defaultSchemeId:operations.id,mappings:[],
      }}),201);
      const assignmentPath=list+'/screens/scheme';
      const assigned=await body<ScreenAssignment>(page.request.put(assignmentPath,{headers,data:{schemeId:scheme.id,version:0}}));
      await page.reload();
      await page.getByRole('button',{name:'Редактировать задачу'}).press('Enter');
      const dialog=page.getByRole('dialog',{name:'Редактировать задачу'});
      const editor=dialog.getByRole('textbox',{name:'Описание'});
      await editor.fill('Сверить заново проект накладной.');
      await dialog.getByRole('button',{name:'ИИ для описания'}).press('Enter');
      await dialog.getByRole('button',{name:'Подготовить текст'}).press('Enter');
      await expect(dialog.getByText(preview,{exact:true})).toBeVisible();
      await dialog.getByRole('button',{name:'Перенести в редактор'}).press('Enter');
      await expect(editor).toHaveText(preview);
      await expect(editor).toBeFocused();
      await capture(page,'description-edit-form');
      await dialog.getByRole('button',{name:'Отмена',exact:true}).press('Enter');
      await expect(dialog).toBeHidden();
      await body(page.request.put(assignmentPath,{headers,data:{schemeId:null,version:assigned.version}}));
    });
    await test.step('translate a prompt to a TQL draft and search across sources',async()=>{
      await page.goto('/search?mode=simple');
      await page.getByRole('button',{name:'Запрос по фразе'}).press('Enter');
      const dialog=page.getByRole('dialog',{name:'Запрос по фразе'});
      const prompt=dialog.getByLabel('Что нужно найти?');
      await expect(prompt).toBeFocused();
      await prompt.fill('Открытые задачи по дате изменения');
      await dialog.getByRole('button',{name:'Составить запрос'}).press('Enter');
      await expect(dialog.getByText('statusCategory = todo ORDER BY updated DESC')).toBeVisible();
      await capture(page,'tql');
      await dialog.getByRole('button',{name:'Перенести в редактор'}).press('Enter');
      await expect(page).toHaveURL(/\/search$/);
      await expect(page.getByRole('textbox',{name:'Запрос TQL'})).toHaveValue('statusCategory = todo ORDER BY updated DESC');
      await expect(page.getByRole('textbox',{name:'Запрос TQL'})).toBeFocused();
      await page.getByRole('link',{name:'Поиск по источникам'}).last().press('Enter');
      await page.getByRole('searchbox',{name:'Поисковая фраза'}).fill('сроки поставки');
      await page.getByRole('button',{name:'Найти',exact:true}).press('Enter');
      await expect(page.getByRole('link',{name:issue.title,exact:true})).toBeVisible();
      await capture(page,'search');
      await page.getByLabel('Режим поиска').selectOption('meaning');
      await page.getByRole('searchbox',{name:'Поисковая фраза'}).fill('как сверить бумаги для груза');
      await page.getByRole('button',{name:'Найти',exact:true}).press('Enter');
      await expect(page.getByText(/^Сходство 100/).first()).toBeVisible();
      await expect(page.getByRole('link',{name:'Порядок приёмки поставки',exact:true})).toBeVisible();
      await capture(page,'semantic-search');
    });
    await test.step('draft and download plain-text release notes',async()=>{
      await page.goto('/projects/'+project.id+'/releases/'+version.id);
      await page.getByRole('button',{name:'Заметки о выпуске',exact:true}).press('Enter');
      const dialog=page.getByRole('dialog');
      await dialog.getByRole('button',{name:'Подготовить заметки с ИИ'}).press('Enter');
      await expect(dialog.getByRole('textbox',{name:'Черновик заметок'})).toHaveValue(preview);
      await capture(page,'release-notes');
      const download=page.waitForEvent('download');
      await dialog.getByRole('button',{name:'Скачать черновик'}).press('Enter');
      expect((await download).suggestedFilename()).toBe('release-notes-draft.txt');
    });
    await test.step('review a suggested subtask in the standard creation form before saving',async()=>{
      await page.goto('/browse/'+issue.key);
      await page.getByRole('button',{name:'Помощник ИИ',exact:true}).press('Enter');
      const assistant=page.getByRole('dialog',{name:'Помощник ИИ'});
      await assistant.getByLabel('Действие').selectOption('breakdown');
      await assistant.getByRole('button',{name:'Предложить подзадачи'}).press('Enter');
      const draftButton=assistant.getByRole('button',{name:'Открыть черновик подзадачи'});
      await expect(draftButton).toBeVisible();
      await draftButton.press('Enter');
      const creation=page.getByRole('dialog',{name:'Создать подзадачу'});
      const title=creation.getByRole('textbox',{name:'Заголовок'});
      await expect(title).toHaveValue('Проверить миграцию');
      await expect(creation.getByRole('textbox',{name:'Описание'})).toHaveText('Сверить все поля');
      await expect(creation.getByText(issue.key,{exact:true})).toBeVisible();
      expect((await body<{items:Issue[]}>(page.request.get('/api/issues/'+issue.key+'/subtasks'))).items).toHaveLength(0);
      await capture(page,'child-draft');
      await page.keyboard.press('Escape');
      await expect(creation).toBeHidden();
      await expect(draftButton).toBeFocused();
      await draftButton.press('Enter');
      await title.fill('Проверить миграцию справочника');
      const created=page.waitForResponse(result=>
        result.request().method()==='POST' && new URL(result.url()).pathname===list+'/issues');
      await creation.getByRole('button',{name:'Создать подзадачу',exact:true}).press('Enter');
      const result=await created;
      expect(result.status(),await result.text()).toBe(201);
      expect(await result.json()).toMatchObject({
        title:'Проверить миграцию справочника',description:'Сверить все поля',parentId:issue.id,
      });
      await expect(creation).toBeHidden();
    });
    await test.step('check for duplicates from the draft title and discard stale matches',async()=>{
      await page.goto('/projects/'+project.id+'/issues');
      await page.getByRole('button',{name:'Создать задачу',exact:true}).first().press('Enter');
      const creation=page.getByRole('dialog',{name:'Создать задачу'});
      const title=creation.getByRole('textbox',{name:'Заголовок'});
      const duplicates=creation.getByRole('button',{name:'Проверить дубли'});
      await expect(duplicates).toBeDisabled();
      await title.fill(similar.title);
      await duplicates.press('Enter');
      const match=creation.getByRole('link',{name:new RegExp(similar.key)});
      await expect(match).toBeVisible();
      await expect(match).toHaveAttribute('target','_blank');
      await capture(page,'create-duplicates');
      const popup=page.context().waitForEvent('page');
      await match.press('Enter');
      const inspected=await popup;
      await expect(inspected).toHaveURL(new RegExp('/browse/'+similar.key+'$'));
      await inspected.close();
      await expect(title).toHaveValue(similar.title);
      await title.fill('Согласовать получателей уведомлений');
      await expect(match).toBeHidden();
      await page.keyboard.press('Escape');
      await expect(creation).toBeHidden();
    });
    await test.step('view monthly usage and switch the interface language',async()=>{
      await page.goto('/profile');
      const meters=page.getByRole('progressbar',{name:'Ваши запросы'});
      await expect(meters).toHaveAttribute('value','11');
      await capture(page,'profile-usage');
      await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}})).toBeOK();
      await page.goto('/admin/ai');
      await expect(page.getByRole('heading',{name:'Artificial intelligence',exact:true})).toBeVisible();
      await expect(page.getByRole('group',{name:'Features'})).toBeVisible();
    });
    expect(errors).toEqual([]);
  } finally {
    const {version:current}=await body<AiSettings>(page.request.get(settingsPath));
    const {keyConfigured:_configured,embeddingKeyConfigured:_embeddingConfigured,...previous}=initial;
    await body(page.request.put(settingsPath,{headers,data:{...previous,version:current,apiKey:null,embeddingApiKey:null}}));
  }
});
