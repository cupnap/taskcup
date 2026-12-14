import type {APIRequestContext, APIResponse, Page} from '@playwright/test';
import type {OnboardingRecord, Page as ResultPage} from '../packages/shared/src';
import {expect, signIn, test, taskcupHeaders, uniqueEmail, uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({actionTimeout:10_000});

const hub = '/api/admin/settings/onboarding';
const screen = '/admin/settings?section=onboarding';
const asset = 'Памятка отдела.png';

async function body<T>(request: Promise<APIResponse>, status: number): Promise<T> {
  const result = await request;
  const payload = await result.text();
  expect(result.status(), payload).toBe(status);
  return (payload ? JSON.parse(payload) : undefined) as T;
}

async function capture(page: Page, request: APIRequestContext, headers: Record<string,string>, name: string, state: string,
  loaded: (language: 'ru'|'en') => Promise<void>, reset?: () => Promise<void>) {
  for (const language of ['ru','en'] as const) {
    await body(request.patch('/api/profile',{headers,data:{name,language,theme:'system'}}),200);
    await page.reload();
    await captureScreen(page,'custom-onboarding-screens',state,undefined,() => loaded(language),language);
    await reset?.();
  }
  await body(request.patch('/api/profile',{headers,data:{name,language:'ru',theme:'system'}}),200);
  await page.reload();
}

async function onboardingAssets(page: Page) {
  const [image, video] = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 300;
    const draw = canvas.getContext('2d')!;
    const paint = (caption: string) => {
      draw.fillStyle='#16364c';
      draw.fillRect(0,0,640,300);
      draw.fillStyle='#81d0ae';
      draw.fillRect(44,54,99,6);
      draw.fillStyle='#eef8f6';
      draw.font='bold 34px sans-serif';
      draw.fillText(caption,44,145);
      draw.fillStyle='#bbdbe0';
      draw.font='20px sans-serif';
      draw.fillText('Поставки · Очередь · Передача смены',44,195);
    };
    paint('Ночная диспетчерская');
    const image = canvas.toDataURL('image/png').split(',')[1]!;
    const stream = canvas.captureStream(12);
    const recorder = new MediaRecorder(stream,{mimeType:'video/webm'});
    const chunks: Blob[] = [];
    const finished = new Promise<void>(resolve => {recorder.onstop=() => resolve();});
    recorder.ondataavailable = event => chunks.push(event.data);
    recorder.start();
    paint('Передача смены');
    await new Promise(resolve => setTimeout(resolve,240));
    paint('Проверьте очередь');
    await new Promise(resolve => setTimeout(resolve,240));
    recorder.stop();
    await finished;
    for (const track of stream.getTracks()) track.stop();
    const bytes = new Uint8Array(await new Blob(chunks,{type:'video/webm'}).arrayBuffer());
    return [image,Array.from(bytes)] as const;
  });
  return {image:Buffer.from(image,'base64'),video:Buffer.from(video)};
}

test('a group scenario supports draft editing, protected cover preview, publishing and skip metrics', async ({page, baseURL, browser, administrator}) => {
  test.setTimeout(240_000);
  const headers = await signIn(page.request,administrator,baseURL!);
  const unique = uniqueTag();
  const name = 'Порядок передачи ночной смены ' + unique;
  const title = 'Добро пожаловать в диспетчерскую';
  const groupName = 'Диспетчеры ночной смены ' + unique;
  const group = await body<{id:string}>(page.request.post('/api/permissions/directory/groups',{headers,data:{name:groupName}}),201);
  const newcomer = await browser.newPage({baseURL});
  const account = {name:'Новый Пользователь',email:uniqueEmail('custom-onboarding'),password:'Длинный-Пароль-Участника-379'};
  try {
    await page.goto(screen);
    await page.getByRole('button',{name:'Создать сценарий',exact:true}).click();
    await expect(page.getByLabel('Название сценария')).toBeFocused();
    await page.getByLabel('Название сценария').fill(name);
    await page.getByLabel('Аудитория сценария').selectOption('group');
    await page.getByRole('checkbox',{name:groupName,exact:true}).check();
    await page.getByLabel('Заголовок приветствия').fill(title);
    await page.getByLabel('Текст приветствия').fill('Перед первой сменой проверьте расписание, контакты и очередь задач.');
    await page.getByRole('button',{name:'Добавить шаг'}).click();
    const next = page.getByRole('group',{name:'Шаг 2'});
    await expect(next.getByLabel('Заголовок приветствия')).toBeFocused();
    await next.getByLabel('Заголовок приветствия').fill('Сверьте расписание');
    await next.getByLabel('Текст приветствия').fill('Согласуйте перераспределение задач с руководителем.');
    await page.getByRole('button',{name:'Сохранить черновик'}).click();
    await expect(page.getByText('Изменения сохранены',{exact:true})).toBeVisible();
    const media = await onboardingAssets(page);
    await page.getByRole('group',{name:'Шаг 1'}).getByText('Загрузить изображение или видео',{exact:true}).click();
    await page.getByTestId('onboarding-step-1-image').setInputFiles({name:asset,mimeType:'image/png',buffer:media.image});
    await expect(page.getByLabel('Изображение шага 1')).not.toHaveValue('');
    await next.getByText('Загрузить изображение или видео',{exact:true}).click();
    await page.getByTestId('onboarding-step-2-video').setInputFiles({name:'Как передать смену.webm',mimeType:'video/webm',buffer:media.video});
    await expect(page.getByLabel('Видео шага 2')).not.toHaveValue('');
    await page.getByRole('button',{name:'Сохранить черновик'}).click();
    await expect(page.getByText('Изменения сохранены',{exact:true})).toBeVisible();
    const preview = page.getByRole('button',{name:'Предпросмотр',exact:true}).first();
    await preview.click();
    const dialog = page.getByRole('dialog',{name:title});
    await expect(dialog.getByRole('img',{name:'Изображение приветствия'})).toHaveJSProperty('naturalWidth',640);
    await dialog.getByRole('button',{name:'Далее'}).click();
    await expect.poll(() => page.locator('video').evaluate(video => (video as HTMLVideoElement).videoWidth)).toBe(640);
    await page.keyboard.press('Escape');
    await expect(preview).toBeFocused();
    await capture(page,page.request,headers,administrator.name,'editor',async () => {
      await expect(page.getByRole('heading',{name,exact:true})).toBeVisible();
    });
    await capture(page,page.request,headers,administrator.name,'preview',async language => {
      if (!await dialog.isVisible())
        await page.getByRole('button',{name:language === 'ru' ? 'Предпросмотр' : 'Preview',exact:true}).first().click();
      await expect(dialog).toBeVisible();
      await page.evaluate(() => window.scrollTo(0,0));
      await expect(dialog.locator('img.onboarding-cover')).toHaveJSProperty('naturalWidth',640);
    },async () => {await page.keyboard.press('Escape');});
    await page.getByRole('button',{name:'Опубликовать сценарий',exact:true}).click();
    await expect(page.getByText('Сценарий опубликован',{exact:true})).toBeVisible();
    await page.getByRole('button',{name:'К списку сценариев',exact:true}).click();
    await capture(page,page.request,headers,administrator.name,'hub',async language => {
      await expect(page.getByRole('heading',{name:language === 'ru' ? 'Сценарии первого входа' : 'Onboarding experiences'})).toBeVisible();
      await expect(page.getByRole('button',{name,exact:true})).toBeVisible();
    });

    const {url,userId} = await body<{url:string;userId:string}>(page.request.post('/api/invites',{headers,data:{email:account.email,name:account.name}}),201);
    await body(newcomer.request.post('/api/invites/accept',{
      headers:taskcupHeaders(baseURL!),data:{token:new URL(url).searchParams.get('token'),password:account.password},
    }),204);
    await body(page.request.put('/api/permissions/directory/groups/'+group.id+'/members/'+userId,{headers}),204);
    const memberHeaders = await signIn(newcomer.request,account,baseURL!);
    await newcomer.goto('/projects');
    await expect(newcomer.getByRole('dialog',{name:title})).toBeVisible();
    await capture(newcomer,newcomer.request,memberHeaders,account.name,'welcome',async () => {
      await expect(newcomer.getByRole('dialog',{name:title})).toBeVisible();
    });
    await expect(newcomer.getByRole('button',{name:'Далее',exact:true})).toBeFocused();
    await newcomer.keyboard.press('Enter');
    await expect(newcomer.getByRole('heading',{name:'Сверьте расписание'})).toBeFocused();
    await newcomer.getByRole('button',{name:'Пропустить сценарий'}).click();
    await expect(newcomer.getByRole('dialog')).toHaveCount(0);
    await expect(newcomer.getByRole('main')).toBeFocused();
    await newcomer.reload();
    await expect(newcomer.getByRole('heading',{name:'Проекты',exact:true})).toBeVisible();
    await expect(newcomer.getByRole('dialog')).toHaveCount(0);
    await page.reload();
    const scenario = page.getByRole('listitem').filter({hasText:name});
    await expect(scenario.getByText('Начали',{exact:true})).toBeVisible();
    await expect(scenario.getByText('Пропустили',{exact:true})).toBeVisible();
    await expect(scenario.getByTestId('onboarding-skipped')).toHaveText('1');
  } finally {
    await newcomer.close();
    const list = await page.request.get(hub + '?limit=100');
    if (list.ok()) {
      const {items} = await list.json() as ResultPage<OnboardingRecord>;
      const record = items.find(item => item.name === name);
      if (record) await body(page.request.delete(hub+'/'+record.id+'?revision='+record.revision,{headers}),204);
    }
    await body(page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}}),200);
  }
});
