import { expect, projectKey, signIn, test } from './fixtures';
import { randomUUID } from 'node:crypto';
import type { APIRequestContext } from '@playwright/test';
import { captureScreen } from './screen-audit';

test.use({locale:'ru-RU',trace:'off'});

async function linkCommit(request:APIRequestContext,headers:Record<string,string>,projectId:string,key:string,at:string) {
  const baseUrl = 'http://vcs-gitlab:3200';
  const repoUrl = baseUrl+'/warehouse/dispatch';
  const webhookSecret = 'fixture-devops-e2e-gitlab-secret';
  const created = await request.post('/api/vcs/connections',{headers,data:{name:'Конвейер склада',provider:'gitlab',
    baseUrl,apiToken:'fixture-gitlab-token',webhookSecret}});
  expect(created.status(),await created.text()).toBe(201);
  const {id,webhookPath} = await created.json() as {id:string;webhookPath:string};
  const connection = '/api/vcs/connections/'+id;
  let repositoryId = '';
  await expect.poll(async () => {
    const repos = await request.get(connection+'/repositories');
    expect(repos.status(),await repos.text()).toBe(200);
    const {items} = await repos.json() as {items:{id:string;path:string}[]};
    repositoryId = items.find(item=>item.path==='warehouse/dispatch')?.id ?? '';
    return repositoryId;
  }).not.toBe('');
  await expect(await request.put(connection+'/repositories/'+repositoryId+'/projects',{headers,data:{projectIds:[projectId]}})).toBeOK();
  const sha = 'da1560886d4f094c3e6c9ef40349f7d38b5d27d7';
  const pushed = await request.post(webhookPath,{headers:{'x-gitlab-token':webhookSecret,
    'x-gitlab-event':'Push Hook','x-gitlab-event-uuid':randomUUID()},data:{
    object_kind:'push',event_name:'push',ref:'refs/heads/'+key+'-warehouse',before:'0'.repeat(40),after:sha,project_id:15,
    project:{id:15,name:'Складская платформа',path_with_namespace:'warehouse/dispatch',web_url:repoUrl},
    user_id:4,user_name:'Инженер склада',user_username:'warehouse-engineer',user_email:'engineer@example.test',
    commits:[{id:sha,message:key+' Сверить остатки склада',timestamp:at,url:repoUrl+'/-/commit/'+sha,
      author:{name:'Инженер склада',email:'engineer@example.test'}}],total_commits_count:1,
  }});
  expect(pushed.status(),await pushed.text()).toBe(202);
}

test('DevOps links pipeline evidence to issues, release readiness and project reports', {tag:'@fixture:vcs-gitlab'}, async ({page, browser, baseURL, administrator}) => {
  const errors:string[] = [];
  page.on('pageerror',error=>errors.push(error.message));
  const headers = await signIn(page.request,administrator,baseURL!);
  await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).toBeOK();
  const projectKeyValue = projectKey('DEV');
  const created = await page.request.post('/api/projects',{headers,data:{key:projectKeyValue,name:'Платформа складской доставки'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};
  const project = '/projects/'+id;
  const api = '/api'+project;
  const version = await page.request.post(api+'/versions',{headers,data:{name:'Поставка на склад · ноябрь'}});
  expect(version.status(),await version.text()).toBe(201);
  const {id:versionId} = await version.json() as {id:string};
  const issueResult = await page.request.post(api+'/issues',{headers,data:{title:'Проверить сборку складского модуля',extensions:{fixVersions:[versionId]}}});
  expect(issueResult.status(),await issueResult.text()).toBe(201);
  const {key} = await issueResult.json() as {key:string};
  const now = Date.now();
  await linkCommit(page.request,headers,id,key,new Date(now-2*60*60*1000).toISOString());

  await page.goto(project+'/code?kind=commit');
  await expect(page.getByRole('heading',{name:'Код',exact:true})).toBeVisible();
  await expect(page.getByText(key+' Сверить остатки склада',{exact:true})).toBeVisible();
  await captureScreen(page,'devops','code-commits');
  const token = await page.request.post('/api/profile/tokens',{headers,data:{name:'Конвейер склада',scopes:['write']}});
  expect(token.status()).toBe(201);
  const {secret} = await token.json() as {secret:string};
  const pipeline = await browser.newContext({baseURL});
  try {
    const lastUpdated = new Date(now).toISOString();
    const common = {sequence:1,lastUpdated,issueKeys:[key]};
    const result = await pipeline.request.post(api+'/devops/bulk',{headers:{authorization:'Bearer '+secret},data:{records:[
      {...common,kind:'build',status:'successful',provider:'github',externalId:'run-129',pipelineId:'delivery/build',
        displayName:'Проверка складского модуля'},
      {...common,kind:'deployment',status:'successful',provider:'gitlab',externalId:'rollout-912',pipelineId:'delivery/deploy',
        displayName:'Развёртывание складского модуля',environment:{id:'terminals',name:'Северные терминалы',type:'production'}},
      {...common,kind:'flag',provider:'launchdarkly',externalId:'manifest',pipelineId:'delivery',
        displayName:'Новая форма журнала отгрузок',enabled:true,
        environments:[{environment:{id:'terminals',name:'Северные терминалы',type:'production'},enabled:true,rollout:25}]},
      {...common,kind:'vulnerability',provider:'github',externalId:'advisory-18',pipelineId:'delivery',
        displayName:'Устаревшая библиотека журнала',severity:'high',status:'open'},
    ]}});
    expect(result.status(),await result.text()).toBe(202);
  } finally {
    await pipeline.close();
  }

  const builds = page.getByRole('link',{name:'Сборки',exact:true});
  await builds.focus();
  await builds.press('Enter');
  await expect(page.getByText('Проверка складского модуля',{exact:true})).toBeVisible();
  await captureScreen(page,'devops','code-builds');

  await page.goto(project+'/code?kind=flag');
  await expect(page.getByText('Новая форма журнала отгрузок',{exact:true})).toBeVisible();
  await expect(page.getByText(/25\s*%/)).toBeVisible();
  await captureScreen(page,'devops','code-flags');

  await page.goto('/browse/'+key);
  const development = page.getByRole('region',{name:'Разработка',exact:true});
  await expect(development.getByText('Проверка складского модуля',{exact:true})).toBeVisible();
  await expect(development.getByText('Развёртывание складского модуля',{exact:true})).toBeVisible();
  await expect(development.getByText('Устаревшая библиотека журнала',{exact:true})).toBeVisible();
  await captureScreen(page,'devops','issue-development',undefined,async () => {
    await development.getByText('Проверка складского модуля',{exact:true}).scrollIntoViewIfNeeded();
  });

  await page.goto(project+'/deployments');
  await expect(page.getByRole('heading',{name:'Развёртывания',exact:true})).toBeVisible();
  await expect(page.getByText('Северные терминалы',{exact:false})).toBeVisible();
  await expect(page.getByRole('link',{name:key,exact:true})).toBeVisible();
  await captureScreen(page,'devops','deployments');

  await page.goto(project+'/security');
  await expect(page.getByRole('heading',{name:'Безопасность',exact:true})).toBeVisible();
  await expect(page.getByText('Устаревшая библиотека журнала',{exact:true})).toBeVisible();
  await captureScreen(page,'devops','security');
  const create = page.getByRole('button',{name:'Создать задачу по уязвимости',exact:true});
  await create.focus();
  await create.press('Enter');
  const dialog = page.getByRole('dialog',{name:'Создать задачу по уязвимости'});
  await expect(dialog.getByRole('textbox',{name:'Название'})).toBeFocused();
  await captureScreen(page,'devops','security-create');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(create).toBeFocused();
  await create.press('Enter');
  await dialog.getByRole('textbox',{name:'Название'}).fill('Обновить библиотеку журнала');
  await dialog.getByRole('button',{name:'Создать задачу',exact:true}).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('status').getByRole('link',{name:'Создана задача '+projectKeyValue+'-2'})).toBeVisible();

  await page.goto(project+'/releases/'+versionId);
  await expect(page.getByRole('heading',{name:'Готовность развёртывания'})).toBeVisible();
  await expect(page.getByText('Все доступные задачи развёрнуты')).toBeVisible();
  await captureScreen(page,'devops','release-readiness');

  for (const [kind,heading] of [
    ['deploymentFrequency','Частота развёртываний'],['cycleTime','Время от коммита до развёртывания'],
  ]) {
    await page.goto(project+'/reports?kind='+kind);
    await expect(page.getByRole('heading',{name:heading,exact:true})).toBeVisible();
    await expect(page.getByRole('table',{name:heading,exact:true}).getByText('Неделя',{exact:true})).toBeVisible();
    if (kind==='cycleTime') await expect(page.getByRole('table',{name:'Задачи за выбранную неделю'}).getByRole('link',{name:key})).toBeVisible();
    await captureScreen(page,'devops','report-'+kind);
  }
  await page.goto(project+'/settings/development-triggers');
  await expect(page.getByRole('heading',{name:'Триггеры разработки',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'Добавить правило',exact:true}).press('Enter');
  await page.getByLabel('Исходный статус',{exact:true}).selectOption({index:1});
  await page.getByLabel('Целевой статус',{exact:true}).selectOption({index:2});
  await captureScreen(page,'devops','workflow-triggers');
  await page.getByRole('button',{name:'Сохранить правила',exact:true}).press('Enter');
  await expect(page.getByRole('status').getByText('Правила сохранены',{exact:true})).toBeVisible();
  await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}})).toBeOK();
  await page.goto(project+'/security');
  await expect(page.getByRole('heading',{name:'Security',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Create work item for vulnerability',exact:true})).toBeVisible();
  expect(errors).toEqual([]);
});

test('Administrator sets the CI/CD retention period from the administration sidebar',async ({page,baseURL,administrator})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  await expect(await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}})).toBeOK();
  const endpoint = '/api/admin/devops-retention';
  const initial = await page.request.get(endpoint);
  await expect(initial).toBeOK();
  const {days:original} = await initial.json() as {days:number};
  await page.goto('/admin/devops-retention');
  await expect(page.getByRole('heading',{name:'Хранение данных CI/CD'})).toBeVisible();
  const days = page.getByRole('spinbutton',{name:'Срок хранения, дней'});
  await expect(days).toHaveValue(String(original));
  await captureScreen(page,'devops','retention');
  await days.fill(String(original===365 ? 366 : 365));
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).press('Enter');
  await expect(page.getByRole('status')).toHaveText('Изменения сохранены');
  const current = await page.request.get(endpoint);
  await expect(current).toBeOK();
  const {version} = await current.json() as {version:number};
  await expect(await page.request.put(endpoint,{headers,data:{version,days:original}})).toBeOK();
});
