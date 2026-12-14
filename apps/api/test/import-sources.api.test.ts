import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {importJobSchema,type ImportJobInput,type IssueOptions} from '@taskcup/shared';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const projects = (f:Fixture) => `/projects/${f.main.id}/imports/jobs`;

async function submit(f:Fixture,user:IssueTestUser,input:ImportJobInput,document:unknown) {
  const form = new FormData();
  form.set('file',new Blob([typeof document === 'string' ? document : JSON.stringify(document)]),'выгрузка');
  form.set('config',JSON.stringify(input));
  const request = await fetch(f.base+projects(f),{method:'POST',headers:{
    cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  },body:form});
  const job = importJobSchema.parse(await response(request,202));
  return projects(f)+'/'+job.id;
}

async function waitFor(f:Fixture,user:IssueTestUser,path:string,state:'ready'|'completed') {
  for (const until = Date.now()+30_000; Date.now()<until;) {
    const job = importJobSchema.parse(await response(await f.request(user,path),200));
    if (job.state === state) return job;
    assert.notEqual(job.state,'failed',JSON.stringify(job));
    await sleep(50);
  }
  assert.fail('Import did not reach '+state);
}

test('C4 previews bare JSON ID overlaps and lets an operator update or skip the visible issues', async t => {
  const f = await issueFixture(t);
  const data = (ids:number[],suffix = '') => ({issues:ids.map(n => ({sourceId:'card-'+n,title:'Карточка '+n+suffix}))});
  const first = await submit(f,f.member,{format:'json',mode:'import'},data([1,2,3]));
  assert.equal((await waitFor(f,f.member,first,'completed')).created,3);

  const later = data([1,2,3,4],' · уточнено');
  const next = await submit(f,f.member,{format:'json',mode:'preview'},later);
  const preview = await waitFor(f,f.member,next,'ready');
  assert.deepEqual(preview.sourceWarnings,[
    {row:1,issueKey:'SHIP-1',kind:'possible'},
    {row:2,issueKey:'SHIP-2',kind:'possible'},
    {row:3,issueKey:'SHIP-3',kind:'possible'},
  ]);
  assert.deepEqual(preview.sourcePlan,{create:4,update:0,skip:0,possible:3});
  await rejected(await f.request(f.member,next+'/run','POST',{sourceMatches:'overwrite'}),400,'INVALID_INPUT');
  await response(await f.request(f.member,next+'/run','POST',{sourceMatches:'update'}),202);
  const complete = await waitFor(f,f.member,next,'completed');
  assert.deepEqual([complete.created,complete.updated,complete.skipped,complete.report?.problemCount],[1,3,0,0]);
  const changed = await response<{title:string}>(await f.request(f.member,'/issues/SHIP-2'),200);
  assert.equal(changed.title,'Карточка 2 · уточнено');

  const repeat = await submit(f,f.member,{format:'json',mode:'import'},later);
  assert.equal((await waitFor(f,f.member,repeat,'completed')).skipped,4);
  const nextExport = data([1,2,3,4,5],' · следующая выгрузка');
  const skip = await submit(f,f.member,{format:'json',mode:'preview'},{
    issues:[{...nextExport.issues[0],attachments:['http://127.0.0.1:1/private']},...nextExport.issues.slice(1)],
  });
  assert.equal((await waitFor(f,f.member,skip,'ready')).sourcePlan?.possible,4);
  await response(await f.request(f.member,skip+'/run','POST',{sourceMatches:'skip'}),202);
  const skipped = await waitFor(f,f.member,skip,'completed');
  assert.deepEqual([skipped.created,skipped.updated,skipped.skipped,skipped.report?.problemCount],[1,0,4,0]);
});

test('Known Trello board exports update only that board and keep prior comments https://developer.atlassian.com/cloud/trello/rest/api-group-boards/', async t => {
  const f = await issueFixture(t);
  const card = 'aa114f2a5af093c902c37e87';
  const board = 'b832e01d87ab3ae0f34b051a';
  const other = '3d960e230af1790c40024419';
  const original = {
    id:board, name:'График обслуживания подъёмников',
    cards:[{id:card,name:'Проверка концевых выключателей',closed:false,idMembers:[],labels:[]}],
    actions:[{type:'commentCard',date:'2023-08-16T05:23:41.671Z',data:{card:{id:card},text:'Выключатели сверены с паспортом'}}],
  };
  const first = await submit(f,f.member,{format:'trello',mode:'import'},original);
  assert.equal((await waitFor(f,f.member,first,'completed')).created,1);
  const separate = await submit(f,f.member,{format:'trello',mode:'import'},{...original,id:other});
  assert.equal((await waitFor(f,f.member,separate,'completed')).created,1);
  const changed = {...original,actions:[
    {type:'commentCard',date:'2023-08-18T14:26:38.097Z',data:{card:{id:card},text:'Новый интервал согласован'}},
    ...original.actions,
  ],cards:[
    {...original.cards[0],name:'Проверка концевых выключателей · актуально'}, {id:'ba12c02c559a844d312758ca',name:'Проверка тормоза'},
  ]};
  const later = await submit(f,f.member,{format:'trello',mode:'preview'},changed);
  const preview = await waitFor(f,f.member,later,'ready');
  assert.deepEqual(preview.sourceWarnings,[{row:1,issueKey:'SHIP-1',kind:'update'}]);
  assert.deepEqual(preview.sourcePlan,{create:1,update:1,skip:0,possible:0});
  await response(await f.request(f.member,later+'/run','POST'),202);
  const complete = await waitFor(f,f.member,later,'completed');
  assert.deepEqual([complete.created,complete.updated,complete.skipped,complete.report?.problemCount],[1,1,0,0]);
  const {rows} = await f.db.pool.query<{title:string;comments:number}>(
    `SELECT title,(SELECT count(*)::int FROM issue_comments c WHERE c.issue_id=i.id) AS comments
     FROM issues i WHERE i.project_id=$1 ORDER BY i.number`,[f.main.id],
  );
  assert.deepEqual(rows,[{title:'Проверка концевых выключателей · актуально',comments:2},{title:'Проверка концевых выключателей',comments:1},
    {title:'Проверка тормоза',comments:0}]);

  const repeat = await submit(f,f.member,{format:'trello',mode:'import'},changed);
  const replayed = await waitFor(f,f.member,repeat,'completed');
  assert.deepEqual([replayed.created,replayed.updated,replayed.skipped],[0,0,2]);
});

test('A source update preserves a newer edit and excludes hidden matches from the preview', async t => {
  const f = await issueFixture(t);
  const data = (suffix:string) => ({source:{id:'project-logistics'},issues:[
    {sourceId:'dock-10',title:'Журнал приёмки '+suffix},
    {sourceId:'dock-11',title:'Пропуск на склад '+suffix},
  ]});
  const first = await submit(f,f.admin,{format:'json',mode:'import'},data('декабрь'));
  assert.equal((await waitFor(f,f.admin,first,'completed')).created,2);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только управляющие',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/SHIP-2/security','PUT',{levelId:level.id}),204);
  await rejected(await f.request(f.member,'/issues/SHIP-2'),404,'NOT_FOUND');

  const next = await submit(f,f.member,{format:'json',mode:'preview'},data('январь'));
  const preview = await waitFor(f,f.member,next,'ready');
  assert.deepEqual(preview.sourceWarnings,[{row:1,issueKey:'SHIP-1',kind:'update'}]);
  assert.deepEqual(preview.sourcePlan,{create:1,update:1,skip:0,possible:0});
  await response(await f.request(f.member,'/issues/SHIP-1','PATCH',{title:'Согласованное изменение'}),200);
  await response(await f.request(f.member,next+'/run','POST'),202);
  const complete = await waitFor(f,f.member,next,'completed');
  assert.deepEqual([complete.created,complete.updated,complete.skipped],[1,0,0]);
  assert.deepEqual(complete.report?.problems,[{row:1,field:'sourceId',code:'CONFLICT'}]);
  const {rows} = await f.db.pool.query<{title:string}>(
    'SELECT title FROM issues WHERE project_id=$1 ORDER BY number',[f.main.id],
  );
  assert.deepEqual(rows.map(row => row.title),['Согласованное изменение','Пропуск на склад декабрь','Пропуск на склад январь']);

  // The byte-identical hidden claim must behave like a new source for this reader.
  const exact = await submit(f,f.member,{format:'json',mode:'preview'},data('декабрь'));
  const exactPreview = await waitFor(f,f.member,exact,'ready');
  assert.deepEqual(exactPreview.sourceWarnings,[{row:1,issueKey:'SHIP-1'}]);
  assert.deepEqual(exactPreview.sourcePlan,{create:1,update:0,skip:1,possible:0});
  await response(await f.request(f.member,exact+'/run','POST'),202);
  const exactDone = await waitFor(f,f.member,exact,'completed');
  assert.deepEqual([exactDone.created,exactDone.updated,exactDone.skipped],[1,0,1]);
});

test('A later named export can adopt an earlier digest-only import with explicit confirmation', async t => {
  const f = await issueFixture(t);
  const issues = [{sourceId:'приемка-481',title:'Закрыть журнал смены'}];
  const old = await submit(f,f.member,{format:'json',mode:'import'},{issues});
  assert.equal((await waitFor(f,f.member,old,'completed')).created,1);
  const createExport = (title:string) => ({source:{id:'journal-project'},issues:[{...issues[0],title}]});
  const adopted = await submit(f,f.member,{format:'json',mode:'preview'},createExport('Закрыть журнал ночной смены'));
  const preview = await waitFor(f,f.member,adopted,'ready');
  assert.deepEqual(preview.sourceWarnings,[{row:1,issueKey:'SHIP-1',kind:'possible'}]);
  await response(await f.request(f.member,adopted+'/run','POST',{sourceMatches:'update'}),202);
  assert.equal((await waitFor(f,f.member,adopted,'completed')).updated,1);
  const later = await submit(f,f.member,{format:'json',mode:'import'},createExport('Закрыть журнал после сверки'));
  assert.equal((await waitFor(f,f.member,later,'completed')).updated,1);
  const issue = await response<{title:string}>(await f.request(f.member,'/issues/SHIP-1'),200);
  assert.equal(issue.title,'Закрыть журнал после сверки');
});

test('A later independent import cannot replace the issue matched by an earlier preview', async t => {
  const f = await issueFixture(t);
  const document = (title:string) => ({issues:[{sourceId:'ticket-912',title}]});
  const original = await submit(f,f.member,{format:'json',mode:'import'},document('Проверить накладную'));
  assert.equal((await waitFor(f,f.member,original,'completed')).created,1);
  const earlier = await submit(f,f.member,{format:'json',mode:'preview'},document('Проверить обновлённую накладную'));
  const ready = await waitFor(f,f.member,earlier,'ready');
  assert.deepEqual(ready.sourceWarnings,[{row:1,issueKey:'SHIP-1',kind:'possible'}]);
  const unrelated = await submit(f,f.member,{format:'json',mode:'import'},document('Пересчитать склад'));
  assert.equal((await waitFor(f,f.member,unrelated,'completed')).created,1);

  assert.deepEqual((await waitFor(f,f.member,earlier,'ready')).sourceWarnings,ready.sourceWarnings);
  await response(await f.request(f.member,earlier+'/run','POST',{sourceMatches:'update'}),202);
  const updated = await waitFor(f,f.member,earlier,'completed');
  assert.deepEqual([updated.created,updated.updated],[0,1]);
  const {rows} = await f.db.pool.query<{title:string}>(
    'SELECT title FROM issues WHERE project_id=$1 ORDER BY number',[f.main.id],
  );
  assert.deepEqual(rows.map(row => row.title),['Проверить обновлённую накладную','Пересчитать склад']);
});

test('A source alias from a moved issue stays outside the original destination', async t => {
  const f = await issueFixture(t);
  const data = (title:string) => ({source:{id:'транспортная-заявка'},issues:[{sourceId:'gate-UI',title}]});
  const first = await submit(f,f.admin,{format:'json',mode:'import'},data('Пересчитать пропуска'));
  assert.equal((await waitFor(f,f.admin,first,'completed')).created,1);
  const archive = await f.project('DEPOT');
  const target = await response<IssueOptions>(await f.request(f.admin,`/projects/${archive.id}/issue-options`),200);
  const moved = await response<{key:string}>(await f.request(f.admin,'/issues/SHIP-1/move','POST',{
    projectId:archive.id,typeId:target.types.find(type => type.isDefault)!.id,
  }),200);
  const next = await submit(f,f.admin,{format:'json',mode:'preview'},data('Обработать новые пропуска'));
  const ready = await waitFor(f,f.admin,next,'ready');
  assert.deepEqual(ready.sourceWarnings,[]);
  assert.deepEqual(ready.sourcePlan,{create:1,update:0,skip:0,possible:0});
  await response(await f.request(f.admin,next+'/run','POST'),202);
  const done = await waitFor(f,f.admin,next,'completed');
  assert.deepEqual([done.created,done.updated],[1,0]);
  const preserved = await response<{title:string}>(await f.request(f.admin,'/issues/'+moved.key),200);
  assert.equal(preserved.title,'Пересчитать пропуска');
});
