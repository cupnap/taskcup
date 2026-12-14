import {saveEvidenceScreenshot} from './screenshots';
import type {Page} from '@playwright/test';
import type {ApiLimitDetails} from '../packages/shared/src';
import {expect,signIn,test} from './fixtures';

test.use({trace:'off',locale:'ru-RU'});

async function capture(page:Page, screen:string) {
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:width===390 ? 844 : 960});
    for (const theme of ['light','dark'] as const) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await expect(page.locator('html')).toHaveAttribute('lang','ru');
      await page.evaluate(()=>document.fonts.ready);
      await page.evaluate(()=>window.scrollTo(0,0));
      await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, screen+'-ru-'+width+'-'+theme+'.png', {
        fullPage:screen.startsWith('api-limits'), animations:'disabled'
      });
    }
  }
}

test('administration edits API quotas with the keyboard and serves localized downloads',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const profile=(language:'ru'|'en')=>page.request.patch('/api/profile',{
    headers,data:{name:administrator.name,language,theme:'system'},
  });
  expect((await profile('ru')).status()).toBe(200);
  const url='/api/admin/api-limits';
  const read=async ():Promise<ApiLimitDetails>=>{
    const result=await page.request.get(url);
    expect(result.status()).toBe(200);
    return result.json();
  };
  const old=await read();
  try {
    await page.goto('/admin/api-limits');
    await expect(page.getByRole('heading',{name:'Лимиты API',exact:true})).toBeVisible();
    const quota=page.getByRole('group',{name:/Почасовая квота/});
    const toggle=quota.getByRole('checkbox',{name:'Включить'});
    await toggle.focus();
    if (!old.pointsPerHour) await toggle.press('Space');
    await toggle.press('Tab');
    const points=quota.getByRole('spinbutton',{name:'Очков в час'});
    await expect(points).toBeFocused();
    await points.fill('66000');
    const ipLimit=page.getByRole('group',{name:'Лимит IP-адреса'});
    await ipLimit.getByRole('checkbox',{name:'Включить'}).check();
    await ipLimit.getByRole('spinbutton',{name:'Размер корзины'}).fill('200');
    const refill=ipLimit.getByRole('spinbutton',{name:'Пополнение в минуту'});
    await refill.fill('80');
    await refill.press('Tab');
    const prefix=ipLimit.getByRole('spinbutton',{name:'Длина префикса IPv6'});
    await expect(prefix).toBeFocused();
    await expect(prefix).toHaveValue(String(old.ip?.ipv6Prefix ?? 64));
    await expect(prefix).toHaveAttribute('min','1');
    await expect(prefix).toHaveAttribute('max','128');
    await expect(prefix).toHaveAttribute('step','1');
    await prefix.fill('56');
    await page.getByRole('searchbox',{name:'Поиск пользователя'}).fill(administrator.name);
    const picker=page.getByRole('combobox',{name:'Пользователь',exact:true});
    await expect(picker.getByRole('option',{name:administrator.name,exact:true})).toHaveCount(1);
    await picker.selectOption({label:administrator.name});
    await page.getByRole('button',{name:'Добавить исключение'}).click();
    const exception=page.getByRole('group',{name:administrator.name,exact:true});
    await exception.getByRole('combobox',{name:'Правило для учётной записи'}).selectOption('custom');
    await exception.getByRole('spinbutton',{name:'Размер корзины'}).fill('1000');
    await exception.getByRole('spinbutton',{name:'Пополнение в минуту'}).fill('1000');
    await page.getByRole('button',{name:'Сохранить изменения'}).click();
    await expect.poll(async ()=>(await read()).pointsPerHour).toBe(66000);
    await expect.poll(async ()=>(await read()).ip).toEqual({capacity:200,refillPerMinute:80,ipv6Prefix:56});
    await expect.poll(async ()=>Object.values((await read()).userOverrides)).toContainEqual({capacity:1000,refillPerMinute:1000});
    await expect(page.getByText('Сейчас ограничений нет.',{exact:false})).toBeVisible();
    await page.reload();
    await expect(prefix).toHaveValue('56');
    await capture(page,'api-limits-ipv6');
    const updated=await profile('en');
    expect(updated.status()).toBe(200);
    expect(await updated.json()).toMatchObject({language:'en'});
    const navigation=await page.goto('/admin/api-limits');
    expect(navigation?.status()).toBe(200);
    await expect(page.locator('html')).toHaveAttribute('lang','en');
    await expect(page.getByRole('heading',{name:'API limits',exact:true})).toBeVisible();
    await expect(page.getByRole('group',{name:'IP address limit'}).getByRole('spinbutton',{name:'IPv6 prefix length'})).toHaveValue('56');
    await page.goto('/api-reference');
    const postman=page.getByRole('link',{name:'Postman collection'});
    await expect(postman).toHaveAttribute('href','/api/postman.json');
    expect((await page.request.get('/api/postman.json')).status()).toBe(200);
    expect((await profile('ru')).status()).toBe(200);
    await page.reload();
    await expect(page.getByRole('link',{name:'Коллекция Postman'})).toBeVisible();
    await capture(page,'api-reference');
  } finally {
    const {version}=await read();
    expect((await page.request.put(url,{headers,data:{
      version,pointsPerHour:old.pointsPerHour,ip:old.ip,exemptUserIds:old.exemptUserIds,userOverrides:old.userOverrides,
    }})).status()).toBe(200);
    expect((await profile('ru')).status()).toBe(200);
  }
});
