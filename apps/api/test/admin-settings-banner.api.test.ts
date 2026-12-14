import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

const admin = '/admin/settings';
const preview = admin+'/banner/preview';
const site = '/site/settings';
const dismiss = '/profile/site-announcement';
const message = '<p title="Часы работы" onclick="bad()">Работы <strong>ночью</strong> &amp; утром. ' +
  '<a href="https://example.test/guide?q=смена&amp;d=1" target="_blank" style="color:red">График смен</a>' +
  '<a href="jav&#x09;ascript:bad()">Ссылка без адреса</a><a href="//example.test/">Внешний адрес</a>' +
  '<a href="/projects">Проекты</a><iframe src="/projects">фрейм</iframe><style>span{color:red}</style>' +
  '<script>bad()</script><svg><a href="bad">графика</a></svg></p>';
const html = '<p title="Часы работы">Работы <strong>ночью</strong> &amp; утром. ' +
  '<a href="https://example.test/guide?q=смена&amp;d=1">График смен</a>' +
  '<a>Ссылка без адреса</a><a>Внешний адрес</a><a href="/projects">Проекты</a></p>';
const banner = {audience:'signed-in',format:'html',dismissible:true,message};
type Site = {version:number;banner:null|typeof banner;bannerRevision?:number};

test('HTML announcement previews, saves and serves only allowlisted markup to its audience', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await rejected(await f.request(f.member,preview,'POST',banner),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,preview,'POST',{...banner,message:'<iframe>hidden</iframe>'}),400,'INVALID_INPUT');
  const rendered = await response<typeof banner>(await f.request(f.admin,preview,'POST',banner),200);
  assert.deepEqual(rendered,{...banner,message:html});
  assert.equal((await response<Site>(await f.request(f.admin,admin),200)).banner,null);
  const saved = await response<Site>(await f.request(f.admin,admin,'PATCH',{version:1,banner}),200);
  assert.deepEqual(saved.banner,rendered);
  assert.equal((await response<Site>(await fetch(f.base+site),200)).banner,null);
  const signedIn = await response<Site>(await f.request(f.member,site),200);
  assert.deepEqual(signedIn.banner,rendered);
  assert.equal(signedIn.bannerRevision,1);
  await rejected(await f.request(f.member,admin,'PATCH',{version:saved.version,banner}),403,'FORBIDDEN');
});

test('dismissing an announcement is personal, idempotent and pinned to its content revision', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const publish = (version:number,message:string,dismissible=true) => f.request(f.admin,admin,'PATCH',{
    version,banner:{...banner,audience:'everyone',message,dismissible},
  }).then(res => response<Site>(res,200));
  const first = await publish(1,'<p>Расписание работ</p>');
  const read = (user:typeof f.member) => f.request(user,site).then(res => response<Site>(res,200));
  const firstRevision = (await read(f.member)).bannerRevision;
  assert.equal(firstRevision,1);
  await rejected(await f.request(f.member,dismiss,'PUT',{revision:'1'}),400,'INVALID_INPUT');
  const jobs = await Promise.all([
    f.request(f.member,dismiss,'PUT',{revision:firstRevision}),
    f.request(f.member,dismiss,'PUT',{revision:firstRevision}),
  ]);
  for (const res of jobs) await response(res,204);
  assert.equal((await read(f.member)).banner,null);
  assert.equal((await read(f.viewer)).bannerRevision,firstRevision);
  assert.equal((await response<Site>(await fetch(f.base+site),200)).bannerRevision,firstRevision);
  const unrelated = await response<Site>(await f.request(f.admin,admin,'PATCH',{
    version:first.version,name:'Трекер склада',
  }),200);
  assert.equal((await read(f.member)).banner,null);
  const revised = await publish(unrelated.version,'<p>Работы перенесены на пятницу</p>');
  assert.equal((await read(f.member)).bannerRevision,2);
  await rejected(await f.request(f.member,dismiss,'PUT',{revision:firstRevision}),409,'CONFLICT');
  await publish(revised.version,'<p>Аварийные работы</p>',false);
  await rejected(await f.request(f.member,dismiss,'PUT',{revision:3}),404,'NOT_FOUND');
  assert.ok((await read(f.member)).banner);
});
