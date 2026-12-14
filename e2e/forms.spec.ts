import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';
import type {Page} from '@playwright/test';

async function screenshot(page: Page, name: string) {
  const evidence = await captureScreen(page, 'forms', name, ['light','dark'], async()=>{
    await page.evaluate(()=>{
      window.scrollTo(0,0);
      document.querySelector('dialog[open]')?.scrollTo(0,0);
    });
  });
  for (const [variant, report] of Object.entries(evidence)) {
    expect(report.truncated, name + ' ' + variant).toEqual([]);
    expect(report.nativeControls, name + ' ' + variant).toEqual([]);
  }
}

test.use({locale:'ru-RU',actionTimeout:10_000});

test('configure and share a form, then attach, submit and reopen a response in an issue', async ({page, browser, administrator, baseURL}) => {
  test.setTimeout(180_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const headers = await signIn(page.request, administrator, baseURL!);
  const profile = await page.request.patch('/api/profile', {headers, data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  const created = await page.request.post('/api/projects', {headers, data:{key:projectKey('FORM'),name:'Регистрация обращений'}});
  expect(created.status(),await created.text()).toBe(201);
  const {id} = await created.json() as {id:string};

  await page.goto('/projects/' + id + '/settings');
  await page.locator('#project-settings-nav').getByRole('link',{name:'Формы',exact:true}).click();
  const add = page.getByRole('button',{name:'Создать форму',exact:true});
  await expect(add).toBeEnabled();
  await expect(page.getByRole('heading',{name:'В проекте пока нет форм'})).toBeVisible();
  await screenshot(page,'settings-empty');
  await add.press('Enter');
  const editor = page.getByRole('dialog',{name:'Создать форму',exact:true});
  await expect(editor.getByRole('textbox',{name:'Название формы'})).toBeFocused();
  await editor.getByRole('textbox',{name:'Название формы'}).fill('Заявка на перевозку');
  await editor.getByRole('textbox',{name:'Описание формы'}).fill('Укажите маршрут и особые требования к доставке.');
  await editor.getByRole('button',{name:'Добавить поле'}).click();
  await editor.getByRole('textbox',{name:'Название поля'}).last().fill('Желаемая дата получения');
  await editor.getByLabel('Тип поля',{exact:true}).last().selectOption('date');
  await editor.getByRole('button',{name:'Переместить поле «Желаемая дата получения» выше'}).click();
  await screenshot(page,'editor');
  await editor.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(editor).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(page.getByRole('heading',{name:'Заявка на перевозку'})).toBeVisible();
  await screenshot(page,'settings');
  const openForm=page.getByRole('link',{name:'Открыть форму',exact:true});
  const share=await openForm.getAttribute('href');
  expect(share).toMatch(/^\/forms\/share\//);
  const guest=await browser.newContext({locale:'ru-RU',baseURL});
  try {
    const tab=await guest.newPage();
    await tab.goto(share!);
    await expect(tab.getByRole('heading',{name:'Форма недоступна'})).toBeVisible();
    await tab.getByRole('link',{name:'Войти',exact:true}).press('Enter');
    await tab.getByLabel('Электронная почта',{exact:true}).fill(administrator.email);
    await tab.getByLabel('Пароль',{exact:true}).fill(administrator.password);
    await tab.getByRole('button',{name:'Войти',exact:true}).click();
    await expect(tab.getByRole('heading',{name:'Заявка на перевозку'})).toBeVisible();
  } finally { await guest.close(); }
  await openForm.click();
  await expect(page.getByRole('heading',{name:'Заявка на перевозку'})).toBeVisible();
  await page.getByRole('textbox',{name:'Заголовок',exact:true}).fill('Повторная доставка на склад');
  await page.getByRole('textbox',{name:'Описание',exact:true}).fill('Требуется согласовать время въезда с диспетчером.');
  await screenshot(page,'share');
  await page.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Ответ отправлен'})).toBeVisible();
  await screenshot(page,'share-submitted');
  await page.getByRole('link',{name:'Открыть задачу'}).click();

  const forms = page.getByRole('region',{name:'Формы задачи'});
  const original = forms.getByRole('heading',{name:'Заявка на перевозку',exact:true});
  await expect(original).toBeVisible();
  const attach = forms.getByRole('button',{name:'Прикрепить форму'});
  await attach.press('Enter');
  const picker = page.getByRole('dialog',{name:'Прикрепить форму'});
  await picker.getByLabel('Шаблон формы').selectOption({label:'Заявка на перевозку'});
  await screenshot(page,'issue-attach');
  await picker.getByRole('button',{name:'Прикрепить',exact:true}).click();
  await expect(picker).toHaveCount(0);
  await expect(original).toHaveCount(2);
  await screenshot(page,'issue');
  await forms.getByRole('button',{name:'Заполнить'}).click();
  const fill = page.getByRole('dialog',{name:'Заявка на перевозку'});
  await fill.getByRole('textbox',{name:'Заголовок',exact:true}).fill('Доставка согласована');
  await screenshot(page,'issue-response');
  await fill.getByRole('button',{name:'Отправить',exact:true}).click();
  await expect(fill).toHaveCount(0);
  await expect(page.getByRole('heading',{name:'Доставка согласована',exact:true})).toBeVisible();
  const reopen=forms.getByRole('button',{name:'Открыть для редактирования',exact:true});
  await expect(reopen).toHaveCount(2);
  await reopen.first().click();
  await expect(forms.getByRole('button',{name:'Заполнить',exact:true})).toHaveCount(1);
  const view=forms.getByRole('button',{name:'Просмотреть',exact:true});
  await expect(view).toHaveCount(1);
  await view.click();
  const submitted=page.getByRole('dialog',{name:'Заявка на перевозку'});
  await expect(submitted.getByText('Доставка согласована',{exact:true})).toBeVisible();
  await screenshot(page,'issue-submitted');
  await submitted.press('Escape');

  const sourceKey=new URL(page.url()).pathname.split('/').at(-1)!;
  const destination=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:'Карточка доставки на проверку'}});
  expect(destination.status(),await destination.text()).toBe(201);
  const {key:destinationKey}=await destination.json() as {key:string};
  await page.goto('/browse/'+destinationKey);
  await forms.getByRole('button',{name:'Копировать форму',exact:true}).click();
  const copy=page.getByRole('dialog',{name:'Скопировать форму из другой задачи'});
  await copy.getByRole('textbox',{name:'Ключ исходной задачи'}).fill(sourceKey);
  const lookup=copy.getByRole('button',{name:'Найти формы задачи'});
  await expect(lookup).toBeEnabled();
  await lookup.press('Enter');
  await copy.getByLabel('Исходная форма').selectOption({index:1});
  await screenshot(page,'issue-copy');
  await copy.getByRole('button',{name:'Копировать форму',exact:true}).click();
  await expect(copy).toHaveCount(0);
  await expect(forms.getByRole('heading',{name:'Заявка на перевозку',exact:true})).toHaveCount(1);
  await expect(page.getByRole('heading',{name:'Доставка согласована',exact:true})).toBeVisible();
  await page.goto('/projects/'+id+'/settings/forms');
  await page.getByRole('button',{name:'Создать форму',exact:true}).click();
  const collector=page.getByRole('dialog',{name:'Создать форму'});
  await collector.getByRole('textbox',{name:'Название формы'}).fill('Сбор отзывов о сервисе');
  await collector.getByLabel('Кто может отправлять ответы').selectOption('public');
  await collector.getByRole('checkbox',{name:'Встроить как виджет на внешний сайт'}).check();
  await collector.getByRole('textbox',{name:'Разрешённые сайты'}).fill('https://support.example.test');
  await screenshot(page,'collector-settings');
  await collector.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(collector).toHaveCount(0);
  const collectorRow=page.getByRole('listitem').filter({has:page.getByRole('heading',{name:'Сбор отзывов о сервисе',exact:true})});
  await expect(collectorRow.getByRole('link',{name:'Открыть форму'})).toHaveCount(0);
  await collectorRow.getByRole('button',{name:'Код виджета',exact:true}).click();
  const embed=page.getByRole('dialog',{name:'Код виджета'});
  await embed.getByRole('button',{name:'Встраиваемая форма',exact:true}).click();
  expect(await embed.getByRole('textbox',{name:'Код виджета'}).inputValue()).toContain('iframe src="'+baseURL+'/api/forms/collector/');
  await screenshot(page,'collector-embed');
  await embed.press('Escape');
  await collectorRow.getByRole('button',{name:'Удалить форму',exact:true}).click();
  const remove=page.getByRole('dialog',{name:'Удалить форму «Сбор отзывов о сервисе»?'});
  await expect(remove.getByRole('button',{name:'Отмена'})).toBeFocused();
  await screenshot(page,'settings-remove');
  await remove.getByRole('button',{name:'Удалить форму',exact:true}).click();
  await expect(collectorRow).toHaveCount(0);
  expect(errors).toEqual([]);
});
