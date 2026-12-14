import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {FormExportJob,FormTemplate,Issue,QuerySavedFilter} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';
import {waitForExport, getSheet} from './form-export-fixture';

test('bulk export applies saved filters and gives identical 404 when access to the job or filter is lost',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/forms';
  const initial=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Подготовить образец приёмки'}),201);
  const title=randomUUID(),labels=randomUUID();
  const template=await response<FormTemplate>(await f.request(f.admin,path,'POST',{
    name:'Приёмка',typeId:initial.typeId,fields:[
      {id:title,label:'Название',kind:'text',mapping:'title',required:true},
      {id:labels,label:'Тип груза',kind:'labels',mapping:'labels'},
    ],
  }),201);
  for (const name of ['Акт приёмки холодильного груза','Акт приёмки сухого груза'])
    await response(await f.request(f.admin,'/forms/share/'+template.id,'POST',{
      version:template.version,answers:{[title]:name,[labels]:name.includes('холодильного')?['холод']:[]},
    }),201);
  const filter=await response<QuerySavedFilter>(await f.request(f.member,'/query/filters','POST',{
    name:'Холодная приёмка',q:'labels = "холод"',share:{kind:'project',id:f.main.id},
  }),201);
  const route=path+'/exports';
  const queued=await response<FormExportJob>(await f.request(f.admin,route,'POST',{filterId:filter.id}),202);
  assert.equal(queued.state,'queued');
  const job=await waitForExport(f,route,queued);
  assert.equal(job.state,'completed',JSON.stringify(job));
  const address=route+'/'+job.id;
  const sheet=await getSheet(await f.request(f.admin,address+'/file'));
  assert.match(sheet,/Акт приёмки холодильного груза/);
  assert.doesNotMatch(sheet,/Акт приёмки сухого груза/);
  const other=await f.user('Второй администратор');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,other.id]);
  const missing=await response(await f.request(f.admin,route+'/'+randomUUID()+'/file'),404);
  assert.deepEqual(await response(await f.request(other,address+'/file'),404),missing);
  await response(await f.request(f.member,'/query/filters/'+filter.id,'PATCH',{share:{kind:'private'}}),200);
  assert.deepEqual(await response(await f.request(f.admin,address+'/file'),404),missing);
  assert.deepEqual(await response(await f.request(f.admin,address),404),missing);
});

test('form export progresses in a second project and safely retries an expired lease after token revocation',async t=>{
  const previous=process.env.FORMS_EXPORT_PROJECT_ACTIVE_JOBS;
  process.env.FORMS_EXPORT_PROJECT_ACTIVE_JOBS='2';
  t.after(()=>{
    if (previous===undefined) delete process.env.FORMS_EXPORT_PROJECT_ACTIVE_JOBS;
    else process.env.FORMS_EXPORT_PROJECT_ACTIVE_JOBS=previous;
  });
  const f=await issueFixture(t);
  const other=await f.project('FERRY');
  const otherRoute='/projects/'+other.id+'/forms/exports';
  const first=await response<FormExportJob>(await f.request(f.admin,otherRoute,'POST',{}),202);
  assert.equal(first.state,'queued');
  assert.equal((await waitForExport(f,otherRoute,first)).state,'completed');
  await f.db.pool.query("INSERT INTO form_export_turns(project_id,lease_until) VALUES($1,clock_timestamp()+interval '1 hour')",[f.main.id]);
  const route='/projects/'+f.main.id+'/forms/exports';
  const token=await response<{id:string;secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Журнал выгрузок',scopes:['read','project:admin'],
  }),201);
  const pending=await response<FormExportJob>(await fetch(f.base+route,{
    method:'POST',headers:{authorization:'Bearer '+token.secret,'content-type':'application/json'},body:'{}',
  }),202);
  assert.equal(pending.state,'queued');
  const sessionJob=await response<FormExportJob>(await f.request(f.admin,route,'POST',{}),202);
  const before=performance.now();
  await rejected(await f.request(f.admin,route,'POST',{}),429,'FORM_EXPORT_BUSY');
  assert.ok(performance.now()-before>=900,'capacity waits until its deadline');
  await rejected(await f.request(f.admin,route+'/'+pending.id+'/file'),409,'FORM_EXPORT_IN_PROGRESS');
  const second=await response<FormExportJob>(await f.request(f.admin,otherRoute,'POST',{}),202);
  assert.equal((await waitForExport(f,otherRoute,second)).state,'completed');
  assert.equal((await response<FormExportJob>(await f.request(f.admin,route+'/'+pending.id),200)).state,'queued');
  await response(await f.request(f.admin,'/profile/tokens/'+token.id,'DELETE'),204);
  await f.db.pool.query(`UPDATE form_export_jobs SET state='running',lease_id=gen_random_uuid(),attempts=1,
    ready_at=clock_timestamp()-interval '1 second' WHERE id=ANY($1::uuid[])`,[[pending.id,sessionJob.id]]);
  await f.db.pool.query("UPDATE form_export_turns SET lease_until='-infinity' WHERE project_id=$1",[f.main.id]);
  const failed=await waitForExport(f,route,pending);
  assert.deepEqual(failed,{id:pending.id,state:'failed',errorCode:'FORM_EXPORT_REVOKED'});
  assert.equal((await waitForExport(f,route,sessionJob)).state,'completed');
  await rejected(await f.request(f.admin,route+'/'+pending.id+'/file'),409,'FORM_EXPORT_FAILED');
  const {rowCount}=await f.db.pool.query('SELECT 1 FROM form_export_targets WHERE job_id=$1',[pending.id]);
  assert.equal(rowCount,0);
});
