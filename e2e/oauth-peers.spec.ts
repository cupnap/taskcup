import {randomUUID} from 'node:crypto';
import {expect,test,signIn,uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test('administrator registers a peer and the profile shows its disconnected status',async({page,baseURL,administrator})=>{
  await signIn(page.request,administrator,baseURL!);
  await page.goto('/admin/oauth?section=peers');
  await expect(page.getByRole('button',{name:'Добавить сервер Taskcup'})).toBeVisible();
  await page.getByRole('button',{name:'Добавить сервер Taskcup'}).click();
  const name='Партнёрский склад '+uniqueTag();
  await page.getByLabel('Название сервера').fill(name);
  await page.getByLabel('Адрес сервера').fill('https://warehouse.example.test');
  await page.getByLabel('Идентификатор клиента').fill(randomUUID());
  await captureScreen(page,'oauth','peer-registration');
  await page.getByRole('button',{name:'Сохранить подключение'}).click();
  await expect(page.getByRole('heading',{name})).toBeVisible();
  await captureScreen(page,'oauth','admin-peers');
  await page.goto('/profile/oauth?section=peers');
  await expect(page.getByRole('heading',{name})).toBeVisible();
  await expect(page.getByText('Отключено',{exact:true})).toBeVisible();
  await captureScreen(page,'oauth','profile-peers');
});
