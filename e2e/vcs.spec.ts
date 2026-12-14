import {saveEvidenceScreenshot} from './screenshots';
import { expect, type APIResponse, type Locator, type Page } from '@playwright/test';
import { test } from './test-artifacts';
import type { Issue, IssueComment, Page as ResultPage, Project, VcsConnection } from '../packages/shared/src';
import { randomUUID } from 'node:crypto';
import { createGreenmailAccount, greenmailHost, greenmailSmtpPort } from '../apps/api/test/fixtures/greenmail';
import { owner as account, signIn, uniqueEmail, uniqueTag } from './fixtures';
import { verifyMailAddress } from './mail-verification';

test.use({locale:'ru-RU',trace:'off'});

const baseProvider = 'http://vcs-gitlab:3200';
const webhookSecret = 'fixture-gitlab-webhook-secret';
const fixtureToken = 'fixture-gitlab-token';
const projectName = 'Платформа доставки VCS';
const commentBody = 'Груз сверили с накладной, расхождений нет.';
const title = 'Приёмка заказов на складе';

async function result<T>(response:APIResponse, status:number) {
  expect(response.status(),await response.text()).toBe(status);
  return await response.json() as T;
}

async function capture(page:Page,name:string,focus:Locator) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390 ? 844 : 960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      await focus.evaluate(element => element.scrollIntoView({block:'start'}));
      await page.evaluate(() => document.fonts.ready);
      if (name==='admin') {
        const address = page.getByRole('textbox',{name:'Адрес вебхука',exact:true});
        await expect(address).toBeVisible();
        expect(await address.evaluate((field:HTMLTextAreaElement)=>field.scrollHeight-field.clientHeight)).toBeLessThanOrEqual(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, `git-${name}-ru-${width}-${theme}.png`, {animations:'disabled', fullPage:name==='admin'});
    }
  }
  await page.setViewportSize({width:1440,height:960});
  await page.emulateMedia({colorScheme:'light'});
}

test('GitLab connection, signed smart push, delivery journal, Development panel and comment',
  {tag:['@fixture:greenmail','@fixture:vcs-gitlab']},async ({page,baseURL}) => {
  const connectionName = 'Складской GitLab ' + uniqueTag();
  const headers = await signIn(page.request,account,baseURL!);
  const sender = await createGreenmailAccount(uniqueEmail('git-smart-sender'));
  await result(await page.request.put('/api/admin/mail/smtp',{headers,data:{
    host:greenmailHost,port:greenmailSmtpPort,security:'tls',from:sender.email,username:sender.login,password:sender.password,
  }}),200);
  await verifyMailAddress(page.request,headers,await createGreenmailAccount(account.email));
  const project = await result<Project>(await page.request.post('/api/projects',{headers,data:{name:projectName,key:'SHIP'}}),201);
  const issue = await result<Issue>(await page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{title}}),201);
  const browserFailures:string[] = [];
  page.on('pageerror',error => browserFailures.push(error.message));

  await page.goto('/admin/git');
  const adminHeading = page.getByRole('heading',{name:'Git',exact:true});
  await expect(adminHeading).toBeVisible();
  await page.getByRole('button',{name:'Добавить подключение',exact:true}).click();
  await page.getByLabel('Название',{exact:true}).fill(connectionName);
  await page.getByLabel('Провайдер',{exact:true}).selectOption('gitlab');
  await page.getByLabel('Базовый URL',{exact:true}).fill(baseProvider);
  await page.getByLabel('Токен API',{exact:true}).fill(fixtureToken);
  await page.getByLabel('Секрет вебхука',{exact:true}).fill(webhookSecret);
  await page.getByLabel('Команды в сообщениях коммитов',{exact:true}).check();
  const saved = page.waitForResponse(res => new URL(res.url()).pathname==='/api/vcs/connections' && res.request().method()==='POST');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  const created = await saved;
  expect(created.status()).toBe(201);
  const connection = await created.json() as VcsConnection;
  await expect(page.getByText('warehouse/dispatch',{exact:true})).toBeVisible();
  await page.getByText('warehouse/dispatch',{exact:true}).click();
  const taskcupProject = page.getByRole('checkbox',{name:new RegExp(projectName)});
  const moreProjects = page.locator('.vcs-project-mapping').getByRole('button',{name:'Ещё проекты',exact:true});
  await expect(async () => {
    if (await taskcupProject.count()) return;
    if (await moreProjects.count() && await moreProjects.isEnabled()) await moreProjects.click();
    throw new Error('The project is not on the loaded pages yet');
  }).toPass({timeout:30_000});
  await expect(taskcupProject).not.toBeChecked();
  await taskcupProject.check();
  const mapped = page.waitForResponse(res => res.request().method()==='PUT' && /\/projects$/.test(new URL(res.url()).pathname));
  await page.getByRole('button',{name:'Сохранить проекты',exact:true}).click();
  expect((await mapped).status()).toBe(200);
  await page.getByRole('button',{name:'Проверить соединение',exact:true}).click();
  await expect.poll(async () => {
    const configuration = await result<VcsConnection>(await page.request.get('/api/vcs/connections/'+connection.id),200);
    return configuration.jobs.find(job => job.kind==='check')?.status;
  }).toBe('completed');
  await page.getByRole('button',{name:'Синхронизировать',exact:true}).click();

  const sha = 'da1560886d4f094c3e6c9ef40349f7d38b5d27d7';
  const repoUrl = baseProvider+'/warehouse/dispatch';
  const delivery = randomUUID();
  const push = await page.request.post(connection.webhookPath,{
    headers:{'x-gitlab-token':webhookSecret,'x-gitlab-event':'Push Hook','x-gitlab-event-uuid':delivery},
    data:{
      object_kind:'push',event_name:'push',ref:'refs/heads/'+issue.key+'-priemka',
      before:'0'.repeat(40),after:sha,project_id:15,
      project:{id:15,name:'Складская платформа',path_with_namespace:'warehouse/dispatch',web_url:repoUrl},
      user_id:4,user_name:account.name,user_username:'example-owner',user_email:account.email,
      commits:[{id:sha,message:issue.key+' #comment '+commentBody,timestamp:'2026-11-20T08:32:00+02:00',
        url:repoUrl+'/-/commit/'+sha,author:{name:account.name,email:account.email}}],
      total_commits_count:1,
    },
  });
  expect(push.status(),await push.text()).toBe(202);
  await expect.poll(async () => {
    const comments = await result<ResultPage<IssueComment>>(await page.request.get('/api/issues/'+issue.key+'/comments'),200);
    return comments.items.map(item => item.body);
  }).toEqual([commentBody]);

  await page.goto('/admin/git');
  await page.getByRole('button',{name:connectionName+' GitLab',exact:true}).click();
  await expect(page.getByText(delivery,{exact:true})).toBeVisible();
  await capture(page,'admin',adminHeading);
  await page.goto('/browse/'+issue.key);
  const development = page.getByRole('heading',{name:'Разработка',exact:true});
  await expect(development).toBeVisible();
  await expect(page.getByRole('link',{name:issue.key+'-priemka',exact:true})).toBeVisible();
  await expect(page.getByRole('link',{name:new RegExp('Приёмка заказов')})).toBeVisible();
  await expect(page.getByText(new RegExp('#comment '+commentBody))).toBeVisible();
  await expect(page.getByText(commentBody,{exact:true})).toBeVisible();
  await capture(page,'development',development);
  expect((await page.request.patch('/api/profile',{headers,data:{name:account.name,language:'en',theme:'system'}})).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading',{name:'Development',exact:true})).toBeVisible();
  await page.goto('/admin/git');
  await expect(page.getByRole('button',{name:'Add connection',exact:true})).toBeVisible();
  expect(browserFailures).toEqual([]);
  expect((await page.request.patch('/api/profile',{headers,data:{name:account.name,language:'ru',theme:'system'}})).status()).toBe(200);
});
