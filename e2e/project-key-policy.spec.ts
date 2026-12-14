import type {APIResponse} from '@playwright/test';
import type {SiteSettings} from '../packages/shared/src';
import {expect,owner,projectKey,signInOwner,test} from './fixtures';
import {captureScreen} from './screen-audit';

async function body<T>(response: Promise<APIResponse>, status = 200) {
  const result = await response;
  const raw = await result.text();
  expect(result.status(),raw).toBe(status);
  return JSON.parse(raw) as T;
}

test('project key settings preview grandfathered keys and enable new patterns in project creation', async ({page,baseURL}) => {
  test.setTimeout(180_000);
  const headers = await signInOwner(page.request,baseURL!);
  const api = '/api/admin/settings';
  const {advanced} = await body<SiteSettings>(page.request.get(api));
  const savedProfile = await body<{name:string;language:'ru'|'en';theme:'system'|'light'|'dark'}>(page.request.get('/api/profile'));
  const profile = (language:'ru'|'en',theme=savedProfile.theme) =>
    body(page.request.patch('/api/profile',{headers,data:{name:owner.name,theme,language}}));
  // The preview lists 20 keys in order. Keep this fixture in its first page
  // when the suite has already created hundreds of grandfathered projects.
  const oldKey = projectKey('AA');
  await body(page.request.post('/api/projects',{headers,data:{name:'Складская инвентаризация',key:oldKey}}),201);
  try {
    await profile('ru','system');
    await page.goto('/admin/settings?section=advanced');
    const rule = page.getByLabel('Регулярное выражение ключа проекта');
    const max = page.getByLabel('Максимальная длина ключа проекта');
    await expect(rule).toBeVisible();
    await rule.fill('[A-Z]{2}_[A-Z0-9]{7}');
    await max.fill('10');
    await expect(page.locator('.site-project-key-preview').getByText(oldKey,{exact:true})).toBeVisible();
    await captureScreen(page,'project-key-screens','policy');
    await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
    await expect(page.getByText('Изменения сохранены',{exact:true})).toBeVisible();
    await page.goto('/projects/new');
    const input = page.getByLabel('Ключ',{exact:true});
    await expect(input).toHaveAttribute('maxlength','10');
    await expect(page.getByText('[A-Z]{2}_[A-Z0-9]{7}',{exact:false})).toBeVisible();
    await captureScreen(page,'project-key-screens','project-create');

    await profile('en','system');
    await page.goto('/admin/settings?section=advanced');
    await expect(page.getByLabel('Project key regular expression')).toHaveValue('[A-Z]{2}_[A-Z0-9]{7}');
    await expect(page.locator('.site-project-key-preview').getByText(oldKey,{exact:true})).toBeVisible();
    await captureScreen(page,'project-key-screens','policy',undefined,undefined,'en');
    await page.goto('/projects/new');
    await expect(page.getByLabel('Key',{exact:true})).toHaveAttribute('maxlength','10');
    await captureScreen(page,'project-key-screens','project-create',undefined,undefined,'en');
    const compatibleKey = projectKey('QK_');
    await page.getByLabel('Name',{exact:true}).fill('Night shift delivery verification');
    await page.getByLabel('Key',{exact:true}).fill(compatibleKey.toLowerCase());
    await page.getByRole('button',{name:'Create project',exact:true}).click();
    await expect(page.getByRole('heading',{name:'Night shift delivery verification'})).toBeVisible();
  } finally {
    const {version} = await body<SiteSettings>(page.request.get(api));
    await body(page.request.patch(api,{headers,data:{version,advanced}}));
    await profile(savedProfile.language);
  }
});
