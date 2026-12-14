import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {readMailbox} from './fixtures/greenmail';
import {eventually,mailFixture} from './fixtures/mail-test';
import {issueFixture,response} from './issues-fixture';

const daily = {kind:'daily', time:'08:15', timeZone:'Europe/Athens'};
const personal = {recipient:{kind:'personal'}, schedule:daily, onlyWhenResults:true};
type Subscription = {id:string; version:number; nextRunAt:string; lastRunAt:string|null};
const path = (filterId:string) => '/query/filters/'+filterId+'/subscriptions';

test('filter subscriptions REST enforces visibility, group permission, schemas and optimistic updates', async t => {
  const f = await issueFixture(t);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Дежурные рейсы',q:'project = SHIP',share:{kind:'project',id:f.main.id},
  }),201);
  const missing = await response(await f.request(f.outsider,path(randomUUID())),404);
  assert.deepEqual(await response(await f.request(f.outsider,path(id)),404),missing);
  await response(await f.request(f.member,path('мусор')),400);
  await response(await f.request(f.member,path(id),'POST',{...personal,schedule:{...daily,time:'25:61'}}),400);
  await response(await f.request(f.member,path(id),'POST',{...personal,schedule:{...daily,timeZone:'Westeros/Wall'}}),400);
  const {rows: [group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES ('Ночные диспетчеры') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)',[group!.id,f.member.id]);
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=false WHERE action='permission-directory.subscriptions.manage'");
  const groupSubscription = {...personal,recipient:{kind:'group',id:group!.id}};
  await response(await f.request(f.member,path(id),'POST',groupSubscription),403);
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=true WHERE action='permission-directory.subscriptions.manage'");
  await response(await f.request(f.viewer,path(id),'POST',groupSubscription),404);
  const subscribed = await response<Subscription>(await f.request(f.member,path(id),'POST',personal),201);
  assert.equal(subscribed.version,1);
  assert.ok(Date.parse(subscribed.nextRunAt)>Date.now());
  const groupResult = await response<Subscription>(await f.request(f.member,path(id),'POST',groupSubscription),201);
  const list = await response<{items:Subscription[];nextCursor:string|null}>(await f.request(f.member,path(id)+'?limit=1'),200);
  assert.equal(list.items.length,1);
  assert.ok(list.nextCursor);
  const url = path(id)+'/'+subscribed.id;
  assert.deepEqual(await response(await f.request(f.viewer,url),404),
    await response(await f.request(f.viewer,path(id)+'/'+randomUUID()),404));
  const updated = await response<Subscription>(await f.request(f.member,url,'PATCH',{version:1,onlyWhenResults:false}),200);
  assert.equal(updated.version,2);
  await response(await f.request(f.member,url,'PATCH',{version:1,onlyWhenResults:true}),409);
  await response(await f.request(f.member,url+'?version=1','DELETE'),409);
  await response(await f.request(f.member,url+'?version=2','DELETE'),204);
  await response(await f.request(f.member,url),404);
  const groupUrl = path(id)+'/'+groupResult.id;
  await response(await f.request(f.member,groupUrl),200);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.member.id]);
  await f.db.pool.query("UPDATE permission_groups SET name='Новый закрытый состав' WHERE id=$1",[group!.id]);
  const withoutGroup = await response<{groupName:null}>(await f.request(f.member,groupUrl),200);
  assert.equal(withoutGroup.groupName,null);
  await response(await f.request(f.member,groupUrl+'/run','POST',{version:groupResult.version}),404);
});

test('scheduled filter digest runs currentUser for each verified group recipient after SMTP recovery',async t=>{
  const f = await mailFixture(t);
  const member = await f.recipient(f.member);
  const viewer = await f.recipient(f.viewer);
  const outsider = await f.recipient(f.outsider);
  const removed = await f.recipient(f.admin);
  const members = [f.member.id,f.viewer.id,f.outsider.id,f.admin.id];
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1)',[members.slice(0,3)]);
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES ('Смена «Север»') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) SELECT $1,unnest($2::uuid[])',[group!.id,members]);
  const first = await f.issue('Принять груз «Север»',f.member.id);
  const other = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',
    {title:'Принять груз «Восток»'}),201);
  const secret = await f.project('OPS',f.admin);
  const hidden = await response<{id:string}>(await f.request(f.admin,'/projects/'+secret.id+'/issues','POST',{title:'Закрытый реестр'}),201);
  // Existing assignments can outlive the assignee's project role.
  await f.db.pool.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[other.id,f.viewer.id]);
  await f.db.pool.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[hidden.id,f.member.id]);
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Маршруты дежурных',q:'assignee = currentUser() ORDER BY key ASC',share:{kind:'all'},
  }),201);
  const subscribed = await response<Subscription>(await f.request(f.admin,path(filter.id),'POST',{
    ...personal,recipient:{kind:'group',id:group!.id},
  }),201);
  const url = path(filter.id)+'/'+subscribed.id;
  await f.db.pool.query("UPDATE query_filter_subscriptions SET next_run_at=now()-interval '1 minute' WHERE id=$1",[subscribed.id]);
  const jobs = () => f.db.pool.query<{user_id:string;state:string}>(
    "SELECT user_id,state FROM mail_delivery WHERE notice_template='query.filter-subscription' ORDER BY user_id");
  await eventually(async()=> (await jobs()).rows.length===3 || undefined,'scheduler did not enqueue all verified recipients');
  await f.configureSmtp();
  await eventually(async()=>{
    const {rows} = await jobs();
    return rows.length===3 && rows.every(row=>row.state===(row.user_id===f.outsider.id?'skipped':'sent')) || undefined;
  },'mail did not respect recipient visibility and empty results');
  const digest = async (inbox:typeof member) => (await readMailbox(inbox)).filter(m=>m.subject?.includes('Маршруты дежурных'));
  const mail = await digest(member);
  assert.equal(mail.length,1);
  assert.match(mail[0]?.text??'',new RegExp(first.key+' .*Север'));
  assert.doesNotMatch(mail[0]?.text??'',/Восток|Закрытый реестр/);
  const viewerMail = await digest(viewer);
  assert.equal(viewerMail.length,1);
  assert.match(viewerMail[0]?.text??'',new RegExp(other.key+' .*Восток'));
  assert.doesNotMatch(viewerMail[0]?.text??'',/Север|Закрытый реестр/);
  assert.equal((await digest(outsider)).length,0);
  assert.equal((await digest(removed)).length,0);
  const result = await response<Subscription>(await f.request(f.admin,url),200);
  assert.ok(result.lastRunAt);
  assert.ok(Date.parse(result.nextRunAt)>Date.now());
});

test('Cron subscriptions use local time for the third Tuesday, Saturdays and the last weekday',async t=>{
  const f = await issueFixture(t);
  const {id} = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:'Календарь диспетчера',q:'project = SHIP',
  }),201);
  const clock = new Intl.DateTimeFormat('en',{hourCycle:'h23',timeZone:'Europe/Athens',weekday:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
  const input = (expression:string)=>({...personal,schedule:{kind:'cron',expression,timeZone:'Europe/Athens'}});
  await response(await f.request(f.member,path(id),'POST',input('0 48 19 22 * THU')),400);
  await response(await f.request(f.member,path(id),'POST',input('0 48 19 ? AUG 3#3 2011-2013')),400);
  for (const [expression,weekday] of [['0 48 19 ? * 3#3','Tue'],['0 48 19 ? * L','Sat'],['0 48 19 LW * ?','weekday']]) {
    const subscription = await response<Subscription>(await f.request(f.member,path(id),'POST',input(expression!)),201);
    const parts = Object.fromEntries(clock.formatToParts(new Date(subscription.nextRunAt)).map(({type,value})=>[type,value]));
    assert.deepEqual([parts.hour,parts.minute],['19','48']);
    if (weekday==='weekday') assert.ok(['Mon','Tue','Wed','Thu','Fri'].includes(parts.weekday!));
    else assert.equal(parts.weekday,weekday);
    if (weekday==='Tue') assert.ok(Number(parts.day)>=15 && Number(parts.day)<=21);
  }
});

test('Filter digests cap ordered results at 200, preserve saved columns in HTML and can send an empty digest',async t=>{
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  const seed = await f.issue('<маршрут> Восток & склад');
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,assignee_id,created_at)
    SELECT project_id,n,type_id,status_id,priority_id,'Складская накладная № '||n,author_id,assignee_id,
      created_at + n*interval '1 minute'
    FROM issues CROSS JOIN generate_series(2,205) n WHERE id=$1`,[seed.id]);
  await f.configureSmtp();
  async function deliver(name:string,q:string) {
    const filter = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
      name,q,columns:['status','title','key'],
    }),201);
    const subscription = await response<Subscription>(await f.request(f.member,path(filter.id),'POST',{
      ...personal,onlyWhenResults:false,
    }),201);
    const {runId} = await response<{runId:string}>(await f.request(f.member,path(filter.id)+'/'+subscription.id+'/run','POST',{
      version:subscription.version,
    }),202);
    return eventually(async()=>{
      const {rows:[job]} = await f.db.pool.query<{state:string}>(`SELECT state FROM mail_delivery
        WHERE notice_template='query.filter-subscription' AND notice_reference=$1`,[runId]);
      if (job?.state!=='sent') return;
      return (await readMailbox(inbox)).find(message=>message.subject?.includes(name));
    },'no verified digest for '+name);
  }
  const digest = await deliver('Сводка склада','project = SHIP ORDER BY created ASC');
  assert.match(String(digest.html),/<th scope="col">Status<\/th><th scope="col">Summary<\/th><th scope="col">Key<\/th>/);
  assert.match(String(digest.html),/&lt;маршрут&gt; Восток &amp; склад/);
  assert.doesNotMatch(String(digest.html),/<маршрут>/);
  const lines = digest.text?.split('\n').filter(line=>/^SHIP-\d+  /.test(line)) ?? [];
  assert.equal(lines.length,200);
  assert.match(lines[0]!,/^SHIP-1 /);
  assert.match(lines[199]!,/^SHIP-200 /);
  const empty = await deliver('Пустая подборка','project = SHIP AND rank < 0');
  assert.match(empty.text??'',/No matching work items/);
  assert.doesNotMatch(empty.text??'',/Складская накладная|SHIP-/);
  await response(await f.request(f.member, '/profile', 'PATCH', {language:'es'}), 200);
  const spanish = await deliver('Resumen de almacén','project = SHIP AND rank < 0');
  assert.match(spanish.subject ?? '', /^Suscripción al filtro · /);
  assert.match(spanish.text ?? '', /No hay tareas coincidentes\./);
  assert.match(String(spanish.html), /<html lang="es" dir="ltr"/);
});
