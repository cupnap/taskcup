import type {PushPolicy} from '../packages/shared/src';
import {expect,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

test('administration edits push durations in hours and preserves legacy seconds',async ({page,administrator,baseURL}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const endpoint = '/api/admin/push';
  const result = await page.request.get(endpoint);
  expect(result.status(),await result.text()).toBe(200);
  const initial = await result.json() as PushPolicy;
  const profile = await page.request.get('/api/profile');
  expect(profile.status(),await profile.text()).toBe(200);
  const {name,language,theme} = await profile.json() as {name:string;language:string;theme:string};
  async function appearance(locale:string,scheme:string) {
    const updated = await page.request.patch('/api/profile',{headers,data:{name,language:locale,theme:scheme}});
    expect(updated.status(),await updated.text()).toBe(200);
  }
  await appearance('ru','system');
  try {
    const legacy = await page.request.patch(endpoint,{headers,data:{...initial,ttlSeconds:3601,maxAgeSeconds:259203}});
    expect(legacy.status(),await legacy.text()).toBe(200);
    await page.goto('/admin/push');
    const heading = page.getByRole('heading',{name:'Доставка push-уведомлений',exact:true});
    await expect(heading).toBeVisible();
    const form = page.getByRole('form',{name:'Доставка push-уведомлений'});
    const ttl = form.getByLabel('Срок хранения у провайдера, часы');
    const age = form.getByLabel('Предельный возраст события, часы');
    await expect(ttl).toHaveValue('1.0003');
    await expect(age).toHaveValue('72.0008');
    const hosts = form.getByLabel('Дополнительные хосты провайдеров');
    const save = form.getByRole('button',{name:'Сохранить изменения'});
    await hosts.fill('push.notify.example.net');
    await hosts.press('Tab');
    await expect(save).toBeFocused();
    await save.press('Enter');
    await expect(form.getByRole('status')).toContainText('Изменения сохранены');
    const retained = await (await page.request.get(endpoint)).json() as PushPolicy;
    expect(retained).toMatchObject({ttlSeconds:3601,maxAgeSeconds:259203,additionalHosts:['push.notify.example.net']});
    await ttl.fill('48');
    await age.fill('24');
    await age.press('Enter');
    await expect(form.getByRole('alert')).toContainText('Предельный возраст');
    await age.fill('82.25');
    await hosts.press('Tab');
    await expect(save).toBeFocused();
    await save.press('Enter');
    await expect(form.getByRole('status')).toContainText('Изменения сохранены');
    const saved = await (await page.request.get(endpoint)).json() as PushPolicy;
    expect(saved).toMatchObject({ttlSeconds:172800,maxAgeSeconds:296100});
    await page.reload();
    await expect(hosts).toHaveValue('push.notify.example.net');
    await expect(age).toHaveValue('82.25');
    await captureScreen(page,'push-settings','admin');
    await appearance('en','system');
    await page.reload();
    await expect(page.getByRole('heading',{name:'Push delivery',exact:true})).toBeVisible();
    await expect(page.getByLabel('Provider retention, in hours')).toHaveValue('48');
    await captureScreen(page,'push-settings','admin',['light','dark'],undefined,'en');
  } finally {
    const latest = await page.request.get(endpoint);
    if (latest.ok()) {
      const {version} = await latest.json() as PushPolicy;
      if (version!==initial.version) {
        const restored = await page.request.patch(endpoint,{headers,data:{...initial,version}});
        expect(restored.status(),await restored.text()).toBe(200);
      }
    }
    await appearance(language,theme);
  }
});
