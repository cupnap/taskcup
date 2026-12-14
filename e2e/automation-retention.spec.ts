import {test,expect,signIn} from './fixtures';
import {captureScreen} from './screen-audit';

test('administrator edits automation run retention by keyboard and reloads a stale policy',async({administrator,page,baseURL})=>{
  const headers = await signIn(page.request,administrator,baseURL!);
  const settings = '/api/admin/automation/retention';
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  await page.goto('/admin/automation');
  await page.getByRole('button',{name:'Использование',exact:true}).press('Enter');
  const journal = page.getByRole('region',{name:'Хранение журнала запусков'});
  const days = journal.getByRole('spinbutton',{name:'Срок хранения, дней'});
  await expect(days).toHaveValue(/^\d+$/);
  for (const variant of Object.values(await captureScreen(page,'automation-retention','settings')))
    expect(variant.truncated).toEqual([]);

  const read = async () => {
    const response = await page.request.get(settings);
    expect(response.status()).toBe(200);
    return await response.json() as {version:number;days:number};
  };
  const initial = await read();
  try {
    const updated = await page.request.put(settings,{headers,data:{version:initial.version,days:90}});
    expect(updated.status()).toBe(200);
    await days.fill('92');
    await days.press('Enter');
    const reload = journal.getByRole('button',{name:'Перезагрузить настройки'});
    await expect(reload).toBeVisible();
    await reload.press('Enter');
    await expect(days).toHaveValue('90');
    await expect(days).toBeFocused();
    await days.fill('92');
    await days.press('Enter');
    await expect(journal.getByRole('status')).toHaveText('Изменения сохранены');
    expect((await read()).days).toBe(92);
  } finally {
    const current = await read();
    expect((await page.request.put(settings,{headers,data:{version:current.version,days:initial.days}})).status()).toBe(200);
  }
  await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  await page.goto('/admin/automation');
  await page.getByRole('button',{name:'Usage',exact:true}).press('Enter');
  await expect(page.getByRole('region',{name:'Run log retention'}).getByRole('spinbutton',{name:'Retention period in days'}))
    .toHaveValue(String(initial.days));
});
