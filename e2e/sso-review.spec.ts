import {randomUUID} from 'node:crypto';
import {expect,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test('SSO callback errors render a localized login page',async ({page})=>{
  const callback = '/api/sso/oidc/'+randomUUID()+'/callback?state=expired';
  const failure = '/login?sso=error&code=SSO_REJECTED';
  const result = await page.request.get(callback,{maxRedirects:0});
  expect(result.status()).toBe(303);
  expect(result.headers().location).toBe(failure);
  await page.goto(callback);
  await expect(page).toHaveURL(failure);
  await expect(page.getByRole('alert')).toHaveText('Не удалось подтвердить вход через провайдера. Обратитесь к администратору.');
  await expect(page.getByRole('button',{name:'Войти',exact:true})).toBeVisible();
  const report = await captureScreen(page,'sso-review','callback-error');
  for (const findings of Object.values(report)) expect(findings.truncated).toEqual([]);
  await page.getByRole('combobox',{name:'Язык'}).selectOption('en');
  await page.goto(callback);
  await expect(page.locator('html')).toHaveAttribute('lang','en');
  await expect(page.getByRole('alert')).toHaveText('Sign-in through the provider could not be verified. Contact your administrator.');
});


test('the administration gate offers IdP re-confirmation for a federated session',async ({page,administrator,baseURL})=>{
  await signIn(page.request,administrator,baseURL!);
  const provider = {id:randomUUID(),protocol:'oidc',name:'Вход сотрудников'};
  await page.route('**/api/auth/admin/verify',route=>route.fulfill({json:{required:true,verified:false,provider}}));
  await page.goto('/admin/sso?section=policy');
  const verify = page.getByRole('button',{name:'Подтвердить через '+provider.name});
  await expect(verify).toBeFocused();
  await expect(page.locator('input[type=password]')).toHaveCount(0);
  const report = await captureScreen(page,'sso-review','federated-admin-verification');
  for (const findings of Object.values(report)) expect(findings.truncated).toEqual([]);
});
