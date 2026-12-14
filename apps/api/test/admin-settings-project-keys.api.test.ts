import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, Page, Project, SiteSettings} from '@taskcup/shared';
import {issueFixture,rejected,response} from './issues-fixture';

const settings = '/admin/settings';
const preview = settings + '/project-keys/preview';
const policy = '/projects/key-policy';

test('a site project-key pattern validates new keys and preserves existing issue URLs', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const legacy = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить накладные после смены'}),201);
  const access = await response<SiteSettings>(await f.request(f.admin,settings),200);
  const expression = '^(?:QA_[0-9]{2}|[A-Z][A-Z0-9_]{254})$';
  const format = {projectKeyFormat:'letters-and-digits',projectKeyPattern:expression,projectKeyMaxLength:255};
  const advanced = {...access.advanced,...format};
  await rejected(await f.request(f.member,settings,'PATCH',{version:access.version,advanced}),403,'FORBIDDEN');
  await response(await f.request(f.admin,settings,'PATCH',{version:access.version,advanced}),200);
  assert.deepEqual(await response(await f.request(f.admin,policy),200),format);
  await rejected(await f.request(f.member,policy),403,'FORBIDDEN');

  const create = (key:string) => f.request(f.admin,'/projects','POST',{name:'Складской контроль комплектации',key});
  for (const key of ['XA_19','QA_9','QA-42','9Q_42','СQ_42','QA_42\n','W'.repeat(256)])
    await rejected(await create(key),400,'INVALID_INPUT');
  for (const key of ['QA_42','W'+'_'.repeat(253)+'7']) {
    const project = await response<Project>(await create(key),201);
    const issue = await response<Issue>(await f.request(f.admin,'/projects/'+project.id+'/issues','POST',{title:'Проверка приёмки резервных грузов'}),201);
    assert.equal(issue.key,key+'-1');
    assert.equal((await response<Issue>(await f.request(f.admin,'/issues/'+issue.key.toLowerCase()),200)).id,issue.id);
    for (const query of ['project = '+key,'key = '+issue.key]) {
      const found = await response<Page<Issue>>(await f.request(f.admin,'/query/search?'+new URLSearchParams({q:query})),200);
      assert.deepEqual(found.items.map(x => x.key),[issue.key]);
    }
    const global = await response<{items:Issue[]}>(await f.request(f.admin,'/query/global?'+new URLSearchParams({text:issue.key})),200);
    assert.deepEqual(global.items.map(x => x.key),[issue.key]);
    const picker = await response<Page<Issue>>(await f.request(f.admin,'/issues/search?'+new URLSearchParams({q:issue.key})),200);
    assert.deepEqual(picker.items.map(x => x.key),[issue.key]);
    await rejected(await f.request(f.member,'/issues/'+issue.key),404,'NOT_FOUND');
  }

  const preserved = await response<Issue>(await f.request(f.member,'/issues/'+legacy.key),200);
  assert.equal(preserved.id,legacy.id);
  const later = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Передать найденные расхождения'}),201);
  assert.equal(later.key,'SHIP-2');
  const {rows:[audit]} = await f.db.pool.query(
    "SELECT method FROM audit_entries WHERE action='admin-settings.manage' AND actor_id=$1",[f.admin.id]);
  assert.equal(audit?.method,'PATCH');
});

test('project key compatibility previews visible legacy keys and invalid or stale rules never apply', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const older = await f.project('PACK5');
  await f.project('HIDDEN1',f.outsider);
  const base = await response<SiteSettings>(await f.request(f.admin,settings),200);
  const rule = {projectKeyFormat:'letters-and-digits',projectKeyPattern:'[A-Z]{2}',projectKeyMaxLength:2};
  const list = (cursor?:string) => f.request(f.admin,preview+'?'+new URLSearchParams({limit:'1',...(cursor && {cursor})}),'POST',rule);
  await rejected(await f.request(f.member,preview,'POST',rule),403,'FORBIDDEN');
  const first = await response<Page<{id:string;key:string}>>(await list(),200);
  assert.deepEqual(first.items.map(p=>p.key),['PACK5']);
  assert.ok(first.nextCursor);
  const second = await response<typeof first>(await list(first.nextCursor),200);
  assert.deepEqual(second.items.map(p=>p.key),['SHIP']);
  assert.equal(second.nextCursor,null);
  assert.equal(first.items[0]?.id,older.id);

  const save = (changes:object) => f.request(f.admin,settings,'PATCH',{
    version:base.version,advanced:{...base.advanced,...rule,...changes},
  });
  for (const bad of [{projectKeyPattern:'[A-Z'},{projectKeyPattern:'A)|(?:B'},{projectKeyPattern:'(A+)\\1'},{projectKeyPattern:'(?=A)A+'},{projectKeyMaxLength:256}])
    await rejected(await save(bad),400,'INVALID_INPUT');
  const successes = await Promise.all([save({}),save({projectKeyPattern:'[A-Z]{3}',projectKeyMaxLength:3})]);
  assert.deepEqual(successes.map(r=>r.status).sort(),[200,409]);
  const committed = await response<SiteSettings>(successes.find(r=>r.ok)!,200);
  const newKey = committed.advanced.projectKeyMaxLength === 2 ? 'QA' : 'QAQ';
  await response(await f.request(f.admin,'/projects','POST',{name:'Инвентаризация возвращённых товаров',key:newKey}),201);
  await rejected(await f.request(f.admin,'/projects','POST',{name:'Инвентаризация возвращённых товаров',key:'QA555'}),400,'INVALID_INPUT');
  assert.equal((await response<Project>(await f.request(f.admin,'/projects/'+older.id),200)).key,'PACK5');
});

test('preview and persistence reject unsafe project key repetition without changing the active policy', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const initial = await response<SiteSettings>(await f.request(f.admin,settings),200);
  const defaults = {projectKeyFormat:'letters-and-digits',projectKeyMaxLength:255};
  for (const projectKeyPattern of ['(?:[A-Z]+)+[0-9]','([A-Z]{1,4}){1,4}_Q','(?:X(?:Y?Z))*','X'.repeat(513)]) {
    const rule = {...defaults,projectKeyPattern};
    await rejected(await f.request(f.admin,preview,'POST',rule),400,'INVALID_INPUT');
    await rejected(await f.request(f.admin,settings,'PATCH',{
      version:initial.version,advanced:{...initial.advanced,...rule},
    }),400,'INVALID_INPUT');
  }
  assert.equal((await response<SiteSettings>(await f.request(f.admin,settings),200)).version,initial.version);
  const allowed = {...defaults,projectKeyPattern:'(?:QA_[0-9]{2}|[[:upper:]]{2})'};
  await response(await f.request(f.admin,preview,'POST',allowed),200);
  await response(await f.request(f.admin,settings,'PATCH',{
    version:initial.version,advanced:{...initial.advanced,...allowed},
  }),200);
  await response(await f.request(f.admin,'/projects','POST',{name:'Складской контроль',key:'QA_24'}),201);
  await rejected(await f.request(f.admin,'/projects','POST',{name:'Складской контроль',key:'QA_2'}),400,'INVALID_INPUT');
});

test('project key compatibility preview has a short database evaluation timeout', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const client = await f.db.pool.connect();
  try {
    await client.query('BEGIN');
    // Block the project visibility check inside the preview's evaluation deadline.
    await client.query('LOCK TABLE permission_extension_rules IN ACCESS EXCLUSIVE MODE');
    const start = performance.now();
    const result = await f.request(f.admin,preview,'POST',{
      projectKeyFormat:'letters-and-digits',projectKeyPattern:'QA_[0-9]{2}',projectKeyMaxLength:255,
    });
    const duration = Math.round(performance.now()-start);
    t.diagnostic('Project key preview cancelled in '+duration+' ms');
    assert.ok(duration<1500,'Project key preview must use a shorter timeout than the default lock wait');
    await rejected(result,503,'PROJECT_KEY_POLICY_TIMEOUT');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

test('project key compatibility can be previewed while issue storage is locked', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const client = await f.db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('LOCK TABLE issues IN ACCESS EXCLUSIVE MODE');
    const result = await response<Page<{key:string}>>(await f.request(f.admin,preview,'POST',{
      projectKeyFormat:'letters-and-digits',projectKeyPattern:'QA_[0-9]{2}',projectKeyMaxLength:255,
    }),200);
    assert.deepEqual(result.items.map(({key}) => key),['SHIP']);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
