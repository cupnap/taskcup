import type {APIResponse,Locator} from '@playwright/test';
import type {Issue,IssueOptions} from '../packages/shared/src';
import {expect,projectKey,signIn,test} from './fixtures';
import {captureScreen} from './screen-audit';

const translations={
  ru:{
    create:'Создать форму',name:'Название формы',title:'Сбой оборудования',field:'Название поля',add:'Добавить поле',
    kind:'Тип поля',groupKind:'Выбор группы',group:'Группа поддержки',groups:'Дежурные группы',parent:'Родительская задача',
    sprint:'Спринт',services:'Затронутые сервисы',parentName:'Модернизация склада',team:'Сетевые инженеры',
    sprintName:'Дежурная смена',service:'Шлюз сканеров',mapping:'Записывать ответ в поле задачи',search:'Поиск вариантов',save:'Сохранить',
    access:'Кто может отправлять ответы',
    open:'Открыть форму',submit:'Отправить',summary:'Заголовок',report:'Терминал не видит шлюз',issue:'Открыть задачу',
    forms:'Формы задачи',view:'Просмотреть',
  },
  en:{
    create:'Create form',name:'Form name',title:'Equipment failure',field:'Field label',add:'Add field',
    kind:'Field type',groupKind:'Group picker',group:'Support team',groups:'On-call groups',parent:'Parent work item',
    sprint:'Sprint',services:'Affected services',parentName:'Warehouse modernization',team:'Network engineers',
    sprintName:'On-call rotation',service:'Scanner gateway',mapping:'Save answer to an issue field',search:'Search choices',save:'Save',
    access:'Who can submit responses',
    open:'Open form',submit:'Submit',summary:'Summary',report:'Terminal cannot reach the gateway',issue:'Open issue',
    forms:'Issue forms',view:'View',
  },
} as const;

async function created<T>(request:Promise<APIResponse>) {
  const result=await request;
  expect(result.status(),await result.text()).toBe(201);
  return await result.json() as T;
}

for (const language of ['ru','en'] as const) test('configure and submit linked form reference fields ('+language+')',async ({page,administrator,baseURL})=>{
  test.setTimeout(150_000);
  const copy=translations[language];
  const headers=await signIn(page.request,administrator,baseURL!);
  const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language,theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  const key=projectKey('FREF');
  const project=await created<{id:string}>(page.request.post('/api/projects',{headers,data:{key,name:copy.title}}));
  const api='/api/projects/'+project.id;
  const settings='/projects/'+project.id+'/settings/forms';
  const options=await page.request.get(api+'/issue-options');
  expect(options.ok(),await options.text()).toBe(true);
  const {types}=await options.json() as IssueOptions;
  const parent=await created<Issue>(page.request.post(api+'/issues',{headers,data:{title:copy.parentName,typeId:types.find(type=>type.epic)!.id}}));
  const board=await created<{id:string}>(page.request.post(api+'/boards',{headers,data:{name:copy.sprintName,kind:'scrum'}}));
  const sprint=await created<{id:string}>(page.request.post('/api/boards/'+board.id+'/sprints',{headers,data:{name:copy.sprintName}}));
  const component=await created<{id:string}>(page.request.post(api+'/components',{headers,data:{name:copy.service}}));
  const teamName=copy.team+' '+key;
  const group=await created<{id:string}>(page.request.post('/api/permissions/directory/groups',{headers,data:{name:teamName}}));
  const mappedGroup=await created<{id:string}>(page.request.post(api+'/custom-fields',{headers,data:{name:copy.group,kind:'group'}}));
  const mappedGroups=await created<{id:string}>(page.request.post(api+'/custom-fields',{headers,data:{name:copy.groups,kind:'groups'}}));

  await page.goto(settings);
  const createForm=page.getByRole('button',{name:copy.create,exact:true});
  await expect(createForm).toBeEnabled();
  await createForm.press('Enter');
  const editor=page.getByRole('dialog',{name:copy.create,exact:true});
  await expect(editor.getByRole('textbox',{name:copy.name,exact:true})).toBeFocused();
  await editor.getByRole('textbox',{name:copy.name,exact:true}).fill(copy.title);
  const firstKind=editor.getByLabel(copy.kind,{exact:true}).first();
  await expect(firstKind.locator('option[value="group"]')).toHaveText(copy.groupKind,{timeout:3_000});

  async function field(label:string,kind:string,mapping:string) {
    await editor.getByRole('button',{name:copy.add,exact:true}).click();
    const row=editor.locator('[data-form-field]').last();
    await row.getByRole('textbox',{name:copy.field,exact:true}).fill(label);
    await row.getByLabel(copy.kind,{exact:true}).selectOption(kind);
    await row.getByLabel(copy.mapping,{exact:true}).selectOption(mapping);
    return row;
  }
  async function select(row:Locator,query:string,match:string|RegExp) {
    const search=row.getByRole('searchbox',{name:copy.search,exact:true});
    await expect(search).toBeVisible({timeout:3_000});
    await search.fill(query);
    const candidate=row.getByRole('checkbox',{name:match,exact:typeof match==='string'});
    await expect(candidate).toBeVisible();
    await candidate.press('Space');
    await expect(candidate).toBeChecked();
  }
  async function shot(name:string,anchor?:Locator) {
    const captures=await captureScreen(page,'forms-references',name,['light','dark'],async()=>{
      await page.evaluate(()=>{
        window.scrollTo(0,0);
        document.querySelector('dialog[open]')?.scrollTo(0,0);
      });
      await anchor?.evaluate(element=>element.scrollIntoView({block:'center'}));
    },language);
    for (const evidence of Object.values(captures)) {
      expect(evidence.truncated).toEqual([]);
      expect(evidence.nativeControls).toEqual([]);
    }
  }
  const single=await field(copy.group,'group',mappedGroup.id);
  await select(single,teamName,teamName);
  await shot('editor-group',single);
  const multiple=await field(copy.groups,'multigroup',mappedGroups.id);
  await select(multiple,teamName,teamName);
  await shot('editor-groups',multiple);
  const parentRow=await field(copy.parent,'parent','parentId');
  await select(parentRow,copy.parentName,new RegExp(copy.parentName));
  await shot('editor-parent',parentRow);
  const sprintRow=await field(copy.sprint,'sprint','sprint');
  await select(sprintRow,copy.sprintName,copy.sprintName);
  await shot('editor-sprint',sprintRow);
  const servicesRow=await field(copy.services,'multiselect','affectedServices');
  await servicesRow.getByRole('checkbox',{name:copy.service,exact:true}).check();
  await shot('editor-services',servicesRow);
  const access=editor.getByLabel(copy.access,{exact:true});
  const groupKind=single.getByLabel(copy.kind,{exact:true}).locator('option[value="group"]');
  await access.selectOption('organization');
  await expect(groupKind).toBeEnabled();
  await access.selectOption('public');
  await expect(groupKind).toBeDisabled();
  await access.selectOption('limited');
  await editor.getByRole('button',{name:copy.save,exact:true}).click();
  await expect(editor).toHaveCount(0);

  await page.getByRole('link',{name:copy.open,exact:true}).click();
  await page.getByRole('textbox',{name:copy.summary,exact:true}).fill(copy.report);
  await page.getByLabel(copy.group,{exact:true}).selectOption(group.id);
  await page.getByRole('group',{name:copy.groups,exact:true}).getByRole('checkbox',{name:teamName,exact:true}).check();
  await page.getByLabel(copy.parent,{exact:true}).selectOption(parent.id);
  await page.getByLabel(copy.sprint,{exact:true}).selectOption(sprint.id);
  await page.getByRole('group',{name:copy.services,exact:true}).getByRole('checkbox',{name:copy.service,exact:true}).check();
  await shot('answer');
  await page.getByRole('button',{name:copy.submit,exact:true}).click();
  await page.getByRole('link',{name:copy.issue,exact:true}).click();
  const issue=await page.request.get('/api/issues/'+new URL(page.url()).pathname.split('/').at(-1));
  expect(issue.ok(),await issue.text()).toBe(true);
  const work=await issue.json() as Issue;
  expect(work.parentId).toBe(parent.id);
  expect(work.extensions?.sprint).toBe(sprint.id);
  expect(work.extensions?.components).toEqual([{id:component.id,name:copy.service,archived:false}]);
  expect(work.extensions?.customFields).toMatchObject({[mappedGroup.id]:group.id,[mappedGroups.id]:[group.id]});
  await page.getByRole('region',{name:copy.forms,exact:true}).getByRole('button',{name:copy.view,exact:true}).click();
  const answer=page.getByRole('dialog',{name:copy.title,exact:true});
  await expect(answer.getByText(teamName,{exact:true})).toHaveCount(2);
  await expect(answer.getByText(copy.parentName)).toBeVisible();
  await shot('response');
});
