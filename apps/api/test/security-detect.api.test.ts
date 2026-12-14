import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {DetectionAlert,DetectionDetail,DetectionKind,DetectionSettings,DeliveredEvent,Issue,Page} from '@taskcup/shared';
import {lockSeeds} from '../src/core/outbox/claims';
import {SecurityDetectionWorker} from '../src/modules/security-detect/correlation';
import {issueFixture,response} from './issues-fixture';

const base = '/admin/security-detect';
const alerts = base+'/alerts';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function waitForAlerts(f:Fixture,kind:DetectionKind,count:number) {
  let seen:DetectionAlert[]=[];
  for (let attempt=0;attempt<80 && seen.length<count;attempt++) {
    const page=await response<Page<DetectionAlert>>(await f.request(f.admin,alerts+'?kind='+kind),200);
    seen=page.items;
    if (seen.length<count) await delay(50);
  }
  assert.equal(seen.length,count,kind);
  return seen;
}

async function pauseCorrelation(f:Fixture) {
  const client = await f.db.pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1,$2))',['security-detect.correlate',lockSeeds.live]);
    return () => client.release(true);
  } catch (error) {
    client.release(true);
    throw error;
  }
}

async function updateSettings(f:Fixture,changes:Partial<DetectionSettings>) {
  const current=await response<DetectionSettings>(await f.request(f.admin,base+'/settings'),200);
  return response<DetectionSettings>(await f.request(f.admin,base+'/settings','PUT',{...current,...changes}),200);
}

test('security detection finds credentials in issues and keeps a versioned investigation without sensitive values', async t=>{
  const f = await issueFixture(t);
  await response(await f.request(f.admin,'/profile','PATCH',{language:'en'}),200);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.member,base+'/alerts'),403);
  await response(await f.request(f.admin,base+'/alerts/нет'),400);
  const missing = await response(await f.request(f.admin,base+'/alerts/'+crypto.randomUUID()),404);
  assert.deepEqual(missing,{error:{code:'NOT_FOUND',message:'Resource not found'}});
  const secret = 'ghp_'+ 'X'.repeat(36);
  await response(await f.request(f.member,f.list,'POST',{title:'Доступ к отчётам',description:'Тестовый ключ '+secret}),201);
  const [finding]=await waitForAlerts(f,'dlp',1);
  assert.ok(finding);
  assert.equal(finding.actorId,f.member.id);
  assert.ok(!JSON.stringify(finding).includes(secret));
  const route = base+'/alerts/'+finding.id;
  const writes = await Promise.all(Array.from({length:2},()=>f.request(f.admin,route,'PATCH',{
    version:finding.version,status:'investigating',
  })));
  assert.deepEqual(writes.map(r=>r.status).sort(),[200,409]);
  const detail = await response<DetectionDetail>(await f.request(f.admin,route),200);
  assert.equal(detail.alert.status,'investigating');
  assert.ok(detail.timeline.length>=2);
  assert.ok(detail.recommendations.length);
  assert.ok(!JSON.stringify(detail).includes(secret));
  const recent = await response<Page<DetectionDetail['timeline'][number]>>(await f.request(f.admin,route+'/timeline?limit=1'),200);
  assert.equal(recent.items[0]?.status,'investigating');
  assert.ok(recent.nextCursor);
  const earlier = await response<Page<DetectionDetail['timeline'][number]>>(
    await f.request(f.admin,route+'/timeline?limit=1&cursor='+recent.nextCursor),200);
  assert.equal(earlier.items[0]?.status,'open');
});

test('security detection correlates bursts of failed sign-in even when security auditing is disabled',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings=await response<{version:number;coverage:Record<string,string>;streamEnabled:boolean}>(
    await f.request(f.admin,'/admin/audit/settings'),200);
  await response(await f.request(f.admin,'/admin/audit/settings','PUT',{...settings,coverage:{...settings.coverage,security:'off'}}),200);
  for (let attempt=0;attempt<5;attempt++) {
    await response(await fetch(f.base+'/auth/login',{method:'POST',headers:{
      'content-type':'application/json',origin:'http://taskcup.test','x-taskcup-request':'1',
    },body:JSON.stringify({email:crypto.randomUUID()+'@example.test',password:'Неверный пароль'})}),401);
  }
  const [finding]=await waitForAlerts(f,'suspiciousLogin',1);
  assert.equal(finding?.evidence.count,5);
  const detail=await response<DetectionDetail>(await f.request(f.admin,alerts+'/'+finding!.id),200);
  assert.equal(detail.activity.length,5);
  assert.ok(!JSON.stringify(detail).includes('127.0.0.1'));
});

test('DLP retains the original classification through quick edits and covers bulk issue and comment content',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const unlock=await pauseCorrelation(f);
  const key='-----BEGIN PRIVATE KEY-----';
  const card='9999 9950 1322 1267';
  const email='qa.distributor@example.test';
  const idNumber='00 000000';
  const credential='p4ssword-отладка';
  let issue:Issue;
  try {
    issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверка доступа',description:key}),201);
    const route='/issues/'+issue.key;
    await response(await f.request(f.member,route,'PATCH',{description:'Ключ удалён из описания',descriptionVersion:issue.descriptionVersion}),200);
    const {id,version}=await response<{id:string;version:number}>(await f.request(f.member,route+'/comments','POST',{
      body:'Карта '+card+', почта '+email+', паспорт '+idNumber+', password='+credential,
    }),201);
    await response(await f.request(f.member,route+'/comments/'+id,'PATCH',{body:'Данные удалены из комментария',version}),200);
    await response(await f.request(f.admin,'/projects/'+f.main.id+'/issue-ops/bulk-create','POST',{
      titles:['Лог ревизии: AKIA'+'X'.repeat(16),'Тестовая карта 4111 1111 1111 1111'],
    }),201);
    const before=await response<Page<DetectionAlert>>(await f.request(f.admin,alerts+'?kind=dlp'),200);
    assert.equal(before.items.length,0);
  } finally { unlock(); }
  const findings=await waitForAlerts(f,'dlp',2);
  const own=findings.find(row=>row.issueId===issue.id);
  assert.equal(own?.evidence.count,2,'the description and the comment of one author form one incident');
  assert.deepEqual(own?.evidence.classifications,['privateKey','embeddedCredential','emailAddress','paymentCard','nationalId']);
  assert.equal(own?.severity,'critical');
  assert.ok(findings.some(row=>row.actorId===f.admin.id && row.evidence.classifications.includes('accessToken')));
  for (const value of [key,card,email,idNumber,credential]) assert.ok(!JSON.stringify(findings).includes(value));
});

test('DLP scans changed custom text and masks findings when the field is outside its current context',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const field=await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{
    name:'Внутреннее примечание',kind:'textarea',
  }),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Настроить импорт накладных'}),201);
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{
    extensions:{customFields:{[field.id]:'Почта представителя завода: materials@example.test'}},
  }),200);
  const [finding]=await waitForAlerts(f,'dlp',1);
  assert.equal(finding?.fieldId,field.id);
  assert.deepEqual(finding?.evidence.classifications,['emailAddress']);
  const configuration=await response<{id:string}>(await f.request(f.admin,'/custom-fields/configurations','POST',{
    name:'Без внутреннего примечания',rules:[{fieldId:field.id,hidden:true}],
  }),201);
  const scheme=await response<{id:string}>(await f.request(f.admin,'/custom-fields/schemes','POST',{
    name:'Публичное отображение',defaultConfigurationId:configuration.id,mappings:[],
  }),201);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/custom-fields/scheme','PUT',{schemeId:scheme.id}),200);
  const masked = await response<DetectionDetail>(await f.request(f.admin,alerts+'/'+finding!.id),200);
  assert.equal(masked.alert.contentAccess,'restricted');
  assert.equal(masked.alert.fieldId,null);
  assert.equal(masked.alert.issueKey,null);
});

test('security administrators see the fact of a DLP alert in an issue they cannot see, without its content',async t=>{
  const f=await issueFixture(t);
  await response(await f.request(f.outsider,'/profile','PATCH',{language:'en'}),200);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.outsider.id]]);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Личный адрес analyst@example.test'}),201);
  const [finding]=await waitForAlerts(f,'dlp',1);
  assert.equal(finding?.issueKey,issue.key);
  assert.equal(finding?.contentAccess,'visible');
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только расследующий администратор',principals:['user:'+f.admin.id],
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  const visible=await response<Page<DetectionAlert>>(await f.request(f.outsider,alerts+'?kind=dlp&limit=1'),200);
  assert.equal(visible.items.length,1);
  const fact=visible.items[0]!;
  assert.deepEqual([fact.id,fact.contentAccess,fact.issueId,fact.issueKey,fact.commentId,fact.projectId],
    [finding!.id,'restricted',null,null,null,f.main.id]);
  assert.ok(!JSON.stringify(visible).includes(issue.key) && !JSON.stringify(visible).includes('analyst@example.test'));
  const detail=await response<DetectionDetail>(await f.request(f.outsider,alerts+'/'+finding!.id),200);
  assert.equal(detail.alert.contentAccess,'restricted');
  assert.ok(!JSON.stringify(detail).includes(issue.key));
  const missing:unknown=await response(await f.request(f.outsider,alerts+'/'+crypto.randomUUID()),404);
  assert.deepEqual(missing,{error:{code:'NOT_FOUND',message:'Resource not found'}});
  await response(await f.request(f.outsider,alerts+'/'+finding!.id,'PATCH',{status:'investigating',version:1}),200);
  const full=await response<DetectionDetail>(await f.request(f.admin,alerts+'/'+finding!.id),200);
  assert.equal(full.alert.issueKey,issue.key);
  assert.equal(full.alert.status,'investigating');
});

test('A DLP administrator outside a comment audience never receives the comment reference',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.outsider.id]]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[f.main.id,f.outsider.id]);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Договорной отдел') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.admin.id]);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Согласовать внутренний график'}),201);
  await response(await f.request(f.outsider,'/issues/'+issue.key),200);
  const {id}=await response<{id:string}>(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{
    body:'Копию заявки согласует dispatcher@example.test',visibility:{type:'group',id:group!.id},
  }),201);
  const [alert]=await waitForAlerts(f,'dlp',1);
  assert.equal(alert?.commentId,id);
  const {items}=await response<Page<DetectionAlert>>(await f.request(f.outsider,alerts+'?kind=dlp'),200);
  assert.deepEqual(items.map(item=>[item.contentAccess,item.issueId,item.commentId,item.actorId]),[['restricted',null,null,null]]);

  const openIssue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Адрес склада warehouse@example.test'}),201);
  const open=(await waitForAlerts(f,'dlp',2)).find(item=>item.issueId===openIssue.id)!;
  assert.ok(open);
  await t.test('actorId matches only visible DLP identities',async()=>{
    async function filtered(reader:typeof f.admin,actorId:string) {
      const {items}=await response<Page<DetectionAlert>>(await f.request(reader,alerts+'?kind=dlp&actorId='+actorId),200);
      return items.map(item=>item.id).sort();
    }
    await response(await f.request(f.member,alerts+'?actorId='+f.admin.id),403);
    await response(await f.request(f.outsider,alerts+'?actorId=broken'),400);
    assert.deepEqual(await filtered(f.outsider,f.outsider.id),[]);
    assert.deepEqual(await filtered(f.admin,f.admin.id),[alert!.id,open.id].sort());
    assert.deepEqual(await filtered(f.outsider,f.admin.id),[open.id]);
  });
  await t.test('related alerts omit restricted DLP identities',async()=>{
    async function related(reader:typeof f.admin,alertId:string) {
      const detail=await response<DetectionDetail>(await f.request(reader,alerts+'/'+alertId),200);
      return detail.relatedAlerts.map(item=>item.id);
    }
    assert.deepEqual(await related(f.admin,alert!.id),[open.id]);
    assert.deepEqual(await related(f.admin,open.id),[alert!.id]);
    assert.deepEqual(await related(f.outsider,alert!.id),[]);
    assert.deepEqual(await related(f.outsider,open.id),[]);
  });
});

test('activity detectors group true export volumes, destructive operations and permission changes',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await updateSettings(f,{deleteThreshold:2,exportThreshold:3,permissionThreshold:1});
  const issues:Issue[]=[];
  for (const title of ['Согласовать договор','Уточнить остатки на складе','Закрыть заявку'])
    issues.push(await response<Issue>(await f.request(f.admin,f.list,'POST',{title}),201));
  const exported=await f.request(f.admin,'/query/export?columns=key,title');
  assert.equal(exported.status,200);
  assert.ok((await exported.text()).includes('Согласовать договор'));
  for (const issue of issues) await response(await f.request(f.admin,'/issues/'+issue.key,'DELETE'),204);
  await response(await f.request(f.admin,'/permissions/directory/groups','POST',{name:'Управление удалёнными заявками'}),201);
  for (const [kind,threshold] of [['massExport',3],['massDelete',2],['permissionChange',1]] as const) {
    const [finding]=await waitForAlerts(f,kind,1);
    assert.equal(finding?.actorId,f.admin.id);
    assert.equal(finding?.evidence.count,threshold);
    assert.equal(finding?.projectId,null);
    assert.ok(finding?.id);
  }
});

test('late retries can complete the original window once and settings changes fence queued observations',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings=await updateSettings(f,{exportThreshold:10});
  const unlock=await pauseCorrelation(f);
  const worker=f.app.get(SecurityDetectionWorker);
  const emit=async (count:number,seconds:number)=>{
    const payload={id:f.member.id,kind:'massExport',count} as const;
    const {rows:[event]}=await f.db.pool.query<DeliveredEvent>(`INSERT INTO outbox_events(type,payload,created_at)
      VALUES('security-detect.activity',$1,statement_timestamp()+$2::integer*interval '1 second')
      RETURNING id,type,payload`,[payload,seconds]);
    return event!;
  };
  try {
    const early=await emit(4,0);
    const later=await emit(6,10);
    await worker.consume(later);
    await worker.consume(early);
    await worker.consume(early);
    const [hit]=await waitForAlerts(f,'massExport',1);
    assert.equal(hit?.evidence.count,10);
    const pending=await emit(100,0);
    const disabled=await updateSettings(f,{enabled:false});
    assert.equal(disabled.enabled,false);
    await worker.consume(pending);
    await updateSettings(f,{enabled:true,exportThreshold:1});
    await worker.consume(pending);
    const list=await response<Page<DetectionAlert>>(await f.request(f.admin,alerts+'?kind=massExport'),200);
    assert.equal(list.items.length,1);
    await response(await f.request(f.admin,base+'/settings','PUT',settings),409);
    await response(await f.request(f.admin,base+'/settings','PUT',{...disabled,windowMinutes:0}),400);
  } finally { unlock(); }
});
