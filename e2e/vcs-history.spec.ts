import { expect, signIn, test, uniqueTag } from './fixtures';
import { captureScreen } from './screen-audit';

test.use({locale:'ru-RU',trace:'off'});

test('The Git connection editor saves the CI history window',async ({page,baseURL,administrator})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  const data = {name:administrator.name,language:'ru',theme:'system'};
  await expect(await page.request.patch('/api/profile',{headers,data})).toBeOK();
  await page.goto('/admin/git');
  await page.getByRole('button',{name:'Добавить подключение',exact:true}).click();
  await page.getByLabel('Провайдер',{exact:true}).selectOption('github');
  await page.getByLabel('Базовый URL',{exact:true}).fill('http://vcs-gitlab:3200/api/v3');
  const name = 'Складские сборки GitHub ' + uniqueTag();
  await page.getByLabel('Название',{exact:true}).fill(name);
  const history = page.getByRole('spinbutton',{name:'Период импорта CI, дней',exact:true});
  await expect(history).toHaveValue('0');
  await history.focus();
  await history.press('ArrowUp');
  await expect(history).toHaveValue('1');
  await history.fill('30');
  await captureScreen(page,'devops','ci-history');
  await page.getByLabel('Секрет вебхука',{exact:true}).fill('ci-history-test-webhook');
  const created = page.waitForResponse(response=>new URL(response.url()).pathname==='/api/vcs/connections' &&
    response.request().method()==='POST');
  await page.getByRole('button',{name:'Сохранить изменения',exact:true}).click();
  expect((await created).status()).toBe(201);
  expect(await (await created).json()).toMatchObject({ciHistoryDays:30});
  await page.getByRole('button',{name:'Изменить настройки',exact:true}).click();
  await expect(history).toHaveValue('30');
  await expect(await page.request.patch('/api/profile',{headers,data:{...data,language:'en'}})).toBeOK();
  try {
    await page.reload();
    await page.getByRole('button',{name:new RegExp(name)}).click();
    await page.getByRole('button',{name:'Edit settings',exact:true}).click();
    await expect(page.getByRole('spinbutton',{name:'CI history window, days',exact:true})).toHaveValue('30');
  } finally {
    await expect(await page.request.patch('/api/profile',{headers,data})).toBeOK();
  }
});
