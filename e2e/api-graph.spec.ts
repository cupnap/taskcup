import {saveEvidenceScreenshot} from './screenshots';
import {test,expect,signIn,projectKey} from './fixtures';

test('GraphQL explorer runs a keyboard query, shows the schema and fits both themes and viewport widths', async ({
  page,baseURL,administrator,
})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const key=projectKey('GRAPH');
  const project=await page.request.post('/api/projects',{headers,data:{key,name:'Складской граф'}});
  expect(project.status(),await project.text()).toBe(201);
  const path='/api-reference/graphql';
  for (const theme of ['light','dark'] as const) {
    const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme}});
    expect(profile.status(),await profile.text()).toBe(200);
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:width===390 ? 844 : 960});
      await page.goto(path);
      await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
      await expect(page.getByRole('heading',{name:'Проводник GraphQL'})).toBeVisible();
      const query=page.getByRole('textbox',{name:'Запрос',exact:true});
      await query.fill(`query Warehouse {
  project(key: "${key}") {
    key
    name
    issues(first: 5) {
      nodes { key title }
    }
  }
}`);
      await query.press('Control+Enter');
      const result=page.getByRole('region',{name:'Ответ'});
      await expect(result.getByText(/Складской граф/)).toBeVisible();
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
      await saveEvidenceScreenshot(page, `api-graph-${width}-${theme}.png`, {fullPage:true});
    }
  }
  await page.getByText('Схема GraphQL',{exact:true}).click();
  await expect(page.getByText(/type WorkGraph/)).toBeVisible();
  await page.getByLabel('Интерфейс').selectOption('graph');
  await page.getByRole('button',{name:'Выполнить запрос'}).click();
  await expect(page.getByRole('region',{name:'Ответ'}).getByText(/WorkGraph/)).toBeVisible();
  const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'dark'}});
  expect(profile.status(),await profile.text()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading',{name:'GraphQL explorer'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Run query'})).toBeVisible();
});
