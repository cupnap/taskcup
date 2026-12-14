import {expect, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';
import type {Locator} from '@playwright/test';

test.use({actionTimeout:10_000});

const translations = {
  ru: {create:'Создать форму', name:'Название формы', add:'Добавить поле', label:'Название поля', kind:'Тип поля',
    required:'Обязательное поле', condition:'Показывать по условию', when:'Управляющее поле', yes:'Да', no:'Нет',
    save:'Сохранить', open:'Открыть форму', submit:'Отправить', issue:'Открыть задачу', forms:'Формы задачи',
    view:'Просмотреть', edit:'Заполнить', reopen:'Открыть для редактирования',
    remove:'Удалить прикреплённую форму', cancel:'Отмена', pdf:'Скачать PDF', xlsx:'Скачать XLSX',
    summary:'Заголовок', addRow:'Добавить строку', columns:'Названия столбцов', attachment:'Выбрать файл',
    section:'Текст раздела', title:'Акт выезда', question:'Нужен выезд', time:'Время прибытия', table:'Состав бригады',
    notes:'Инструкция', detail:'Заявка на выезд к складу', file:'Фото участка', history:'История', submitted:'Отправлена'},
  en: {create:'Create form', name:'Form name', add:'Add field', label:'Field label', kind:'Field type',
    required:'Required field', condition:'Show conditionally', when:'Controlling field', yes:'Yes', no:'No',
    save:'Save', open:'Open form', submit:'Submit', issue:'Open issue', forms:'Issue forms',
    view:'View', edit:'Fill in', reopen:'Open for edits',
    remove:'Remove attached form', cancel:'Cancel', pdf:'Download PDF', xlsx:'Download XLSX',
    summary:'Summary', addRow:'Add row', columns:'Column names', attachment:'Choose file',
    section:'Section text', title:'Site visit request', question:'Site visit needed', time:'Arrival time', table:'Crew members',
    notes:'Instructions', detail:'Visit requested for the warehouse', file:'Site image', history:'History', submitted:'Submitted'},
} as const;

const cascadeCopy={
  ru:{label:'Место осмотра', childLabel:'Уточнение для поля «Место осмотра»', parent:'Родительский вариант',
    choice:'Вариант ответа', add:'Добавить вариант', root:'Склад', child:'Погрузочная рампа'},
  en:{label:'Inspection site', childLabel:'Subchoice for “Inspection site”', parent:'Parent choice',
    choice:'Choice label', add:'Add choice', root:'Warehouse', child:'Loading bay'},
} as const;

for (const language of ['ru','en'] as const) test('conditional form builder, table, file, exports and removal ('+language+')',async ({page,browser,administrator,baseURL})=>{
  test.setTimeout(150_000);
  const copy=translations[language];
  const cascade=cascadeCopy[language];
  const headers=await signIn(page.request,administrator,baseURL!);
  expect((await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}})).status()).toBe(200);
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('VISIT'),name:copy.title}});
  expect(project.status(),await project.text()).toBe(201);
  const {id}=await project.json() as {id:string};
  await page.goto('/projects/'+id+'/settings/forms');
  const createForm=page.getByRole('button',{name:copy.create,exact:true});
  await expect(createForm).toBeEnabled();
  await createForm.press('Enter');
  const editor=page.getByRole('dialog',{name:copy.create});
  await editor.getByRole('textbox',{name:copy.name}).fill(copy.title);
  async function field(name:string,kind:string) {
    await editor.getByRole('button',{name:copy.add,exact:true}).click();
    const row=editor.locator('[data-form-field]').last();
    await row.getByRole('textbox',{name:copy.label,exact:true}).fill(name);
    await row.getByLabel(copy.kind,{exact:true}).selectOption(kind);
    return row;
  }
  await field(copy.question,'boolean');
  const time=await field(copy.time,'time');
  await time.getByText(copy.condition,{exact:true}).click();
  await time.getByLabel(copy.when,{exact:true}).selectOption({label:copy.question});
  await time.getByLabel(copy.yes,{exact:true}).check();
  await time.getByRole('checkbox',{name:copy.required}).check();
  const table=await field(copy.table,'table');
  await table.getByRole('textbox',{name:copy.columns}).fill(language==='ru'?'Имя\nРоль':'Name\nRole');
  const section=await field(copy.notes,'section');
  await section.getByRole('textbox',{name:copy.section}).fill(language==='ru'?'**Проверить** пропуск.':'**Check** the access card.');
  await field(copy.file,'attachment');
  const selection=await field(cascade.label,'cascade');
  for (const name of [cascade.root,cascade.child]) {
    await selection.getByRole('button',{name:cascade.add,exact:true}).click();
    await selection.getByRole('textbox',{name:cascade.choice,exact:true}).last().fill(name);
  }
  await selection.getByLabel(cascade.parent,{exact:true}).last().selectOption({label:cascade.root});

  const shot=async(name:string,focus?:Locator)=>{
    const evidence=await captureScreen(page,'forms-review',name,['light','dark'],async()=>{
      await page.evaluate(()=>document.querySelector('dialog[open]')?.scrollTo(0,0));
      await focus?.evaluate(element=>element.scrollIntoView({block:'center'}));
    },language);
    for (const finding of Object.values(evidence)) {
      expect(finding.nativeControls).toEqual([]);
      expect(finding.truncated).toEqual([]);
    }
  };
  await shot('editor');
  await shot('editor-condition',editor.locator('.forms-field-rule[open]'));
  await shot('editor-table',editor.getByRole('textbox',{name:copy.columns}));
  await editor.getByRole('button',{name:copy.save,exact:true}).click();
  await expect(editor).toHaveCount(0);
  await shot('templates');
  const reviewer=await browser.newContext({baseURL});
  try {
    const account={name:language==='ru'?'Пример Читателя Формы':'Example Form Reader',email:uniqueEmail('form-reader'),password:'Member-Form-Review-1028'};
    const invite=await page.request.post('/api/invites',{headers,data:{name:account.name,email:account.email}});
    expect(invite.status(),await invite.text()).toBe(201);
    const {url,userId}=await invite.json() as {url:string;userId:string};
    expect((await reviewer.request.post('/api/invites/accept',{
      headers,data:{token:new URL(url).searchParams.get('token'),password:account.password},
    })).status()).toBe(204);
    expect((await page.request.post('/api/projects/'+id+'/members',{headers,data:{userId,role:'viewer'}})).status()).toBe(201);
    await signIn(reviewer.request,account,baseURL!);
    expect((await reviewer.request.patch('/api/profile',{headers,data:{name:account.name,language,theme:'system'}})).status()).toBe(200);
    const memberPage=await reviewer.newPage();
    await memberPage.goto('/projects/'+id+'/settings/forms');
    await expect(memberPage.getByRole('listitem').getByRole('heading',{name:copy.title,exact:true})).toBeVisible();
    await expect(memberPage.getByRole('button',{name:copy.create,exact:true})).toHaveCount(0);
    await captureScreen(memberPage,'forms-review','templates-readonly',['light','dark'],undefined,language);
  } finally {
    await reviewer.close();
  }
  await page.getByRole('link',{name:copy.open,exact:true}).click();
  await page.getByRole('textbox',{name:copy.summary,exact:true}).fill(copy.detail);
  const question=page.getByLabel(copy.question,{exact:true});
  await question.selectOption('false');
  await expect(page.getByLabel(copy.time,{exact:true})).toHaveCount(0);
  await question.selectOption('true');
  await page.getByLabel(copy.time,{exact:true}).fill('17:30');
  await page.getByRole('button',{name:copy.addRow,exact:true}).press('Enter');
  const cells=page.getByRole('table',{name:copy.table}).getByRole('textbox');
  await expect(cells.first()).toBeFocused();
  await cells.first().fill(language==='ru'?'Севилья':'Seville');
  await cells.last().fill(language==='ru'?'Координатор':'Coordinator');
  await expect(page.getByLabel(cascade.childLabel,{exact:true})).toBeDisabled();
  await page.getByLabel(cascade.label,{exact:true}).selectOption({label:cascade.root});
  await page.getByLabel(cascade.childLabel,{exact:true}).selectOption({label:cascade.child});
  await page.locator('.forms-answer-fields input[type=file]').setInputFiles({
    name:'site-notes.txt',mimeType:'text/plain',buffer:Buffer.from('The loading gate is open'),
  });
  await expect(page.getByText('site-notes.txt',{exact:true})).toBeVisible();
  await shot('share');
  await page.getByRole('button',{name:copy.submit,exact:true}).click();
  await page.getByRole('link',{name:copy.issue,exact:true}).click();
  const forms=page.getByRole('region',{name:copy.forms});
  await expect(forms.getByRole('heading',{name:copy.title,exact:true})).toBeVisible();
  await shot('issue',forms);
  await forms.getByRole('button',{name:copy.view,exact:true}).click();
  const response=page.getByRole('dialog',{name:copy.title,exact:true});
  await expect(response.getByText(language==='ru'?'17:30':'05:30 PM',{exact:true})).toBeVisible();
  await expect(response.getByText(cascade.root+' / '+cascade.child,{exact:true})).toBeVisible();
  await expect(response.getByRole('link',{name:'site-notes.txt'})).toBeVisible();
  await shot('response');
  for (const name of [copy.pdf,copy.xlsx]) {
    const [download]=await Promise.all([page.waitForEvent('download'),response.getByRole('link',{name,exact:true}).click()]);
    expect(await download.failure()).toBeNull();
  }
  await response.press('Escape');
  await forms.getByRole('button',{name:copy.reopen,exact:true}).click();
  await forms.getByRole('button',{name:copy.edit,exact:true}).click();
  const edit=page.getByRole('dialog',{name:copy.title,exact:true});
  await edit.locator('input[type=file]').setInputFiles({
    name:'gate-notes.txt',mimeType:'text/plain',buffer:Buffer.from('The technician arrived at 17:30'),
  });
  await shot('response-edit',edit.getByText('gate-notes.txt',{exact:true}));
  await edit.getByRole('button',{name:copy.submit,exact:true}).click();
  await expect(edit).toHaveCount(0);
  await forms.getByRole('button',{name:copy.view,exact:true}).click();
  await expect(response.getByRole('link',{name:'site-notes.txt'})).toBeVisible();
  await expect(response.getByRole('link',{name:'gate-notes.txt'})).toBeVisible();
  await response.press('Escape');
  await forms.getByRole('button',{name:copy.remove,exact:true}).click();
  const confirm=page.getByRole('dialog');
  await expect(confirm.getByRole('button',{name:copy.cancel,exact:true})).toBeFocused();
  await shot('remove');
  await confirm.getByRole('button',{name:copy.remove,exact:true}).click();
  await expect(forms.getByRole('heading',{name:copy.title,exact:true})).toHaveCount(0);
  const history=page.getByRole('button',{name:copy.history,exact:true});
  await history.click();
  const change=page.getByText(copy.title+' · '+copy.submitted,{exact:true});
  await expect(change.first()).toBeVisible();
  await shot('history',change.first());
});
