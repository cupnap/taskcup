import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

const hub = '/admin/settings/onboarding';
const welcome = '/profile/custom-onboarding';
const everyone = {kind:'everyone'};
const step = {title:'Первая ночная смена', message:'Сверьте адреса и сроки доставки в проекте.'};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYQ8AAAAASUVORK5CYII=', 'base64');
type Campaign = {id:string;revision:number;publishedRevision:number|null;metrics:{started:number;completed:number;skipped:number}};
type Prompt = {id:string;revision:number;steps:{title:string}[]};

test('onboarding publishes targeted drafts, preserves assigned revisions and counts terminal outcomes once', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const get = (path: string) => f.request(f.admin,path);
  const create = (name: string, audience: object) => f.request(f.admin,hub,'POST',{name,audience,steps:[step]}).then(r => response<Campaign>(r,201));
  const publish = (c: Campaign) => f.request(f.admin,hub+'/'+c.id+'/publication','PUT',{revision:c.revision,published:true});
  const login = (id: string) => f.db.pool.query('UPDATE users SET last_login_at=clock_timestamp() WHERE id=$1',[id]);

  await rejected(await f.request(f.member,hub),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,hub,'POST',{name:'Некорректный',audience:everyone,steps:[]}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,hub+'/'+randomUUID()),404,'NOT_FOUND');
  const draft = await create('Общее приветствие', everyone);
  assert.equal(draft.publishedRevision,null);
  await login(f.outsider.id);
  assert.equal(await response(await f.request(f.outsider,welcome),200),null);
  const fallback = await response<Campaign>(await publish(draft),200);
  const duplicate = await create('Второе общее приветствие',everyone);
  await rejected(await publish(duplicate),409,'ONBOARDING_AUDIENCE_CONFLICT');

  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Ночная смена') RETURNING id");
  const targeted = await create('Для ночной смены', {kind:'group',ids:[group!.id]});
  const role = await create('Для участников проекта', {kind:'role',ids:['member']});
  await response(await publish(targeted),200);
  await response(await publish(role),200);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.member.id]);
  await login(f.member.id);
  await login(f.viewer.id);
  const member = await response<Prompt>(await f.request(f.member,welcome),200);
  const viewer = await response<Prompt>(await f.request(f.viewer,welcome),200);
  assert.equal(member.id,targeted.id);
  assert.equal(viewer.id,fallback.id);

  const edited = await response<Campaign>(await f.request(f.admin,hub+'/'+targeted.id,'PUT',{
    revision:targeted.revision,name:'Для ночной смены',audience:{kind:'group',ids:[group!.id]},
    steps:[{...step,title:'Новая редакция памятки'}],
  }),200);
  async function nextGroupMember(name: string) {
    const account = await f.user(name);
    await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,account.id]);
    await login(account.id);
    return response<Prompt>(await f.request(account,welcome),200);
  }
  assert.equal((await nextGroupMember('Александра Морозова')).steps[0]?.title,step.title);
  await response(await publish(edited),200);
  assert.equal((await nextGroupMember('Екатерина Данилова')).steps[0]?.title,'Новая редакция памятки');
  assert.equal((await response<Prompt>(await f.request(f.member,welcome),200)).steps[0]?.title,step.title);
  const progress = (person: typeof f.member, prompt: Prompt, status: string) =>
    f.request(person,welcome+'/'+prompt.id,'PUT',{revision:prompt.revision,status});
  await rejected(await progress(f.outsider,member,'started'),404,'NOT_FOUND');
  await rejected(await progress(f.member,member,'invalid'),400,'INVALID_INPUT');
  const concurrent = await Promise.all([progress(f.member,member,'completed'),progress(f.member,member,'skipped')]);
  for (const result of concurrent) await response(result,204);
  await response(await progress(f.viewer,viewer,'started'),204);
  await response(await progress(f.viewer,viewer,'skipped'),204);
  assert.equal(await response(await f.request(f.member,welcome),200),null);
  const metrics = (await response<Campaign>(await get(hub+'/'+targeted.id),200)).metrics;
  assert.equal(metrics.started,1);
  assert.equal(metrics.completed+metrics.skipped,1);
  assert.deepEqual((await response<Campaign>(await get(hub+'/'+draft.id),200)).metrics,{started:1,completed:0,skipped:1});

  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.member.id]);
  const late = await f.user('Денис Лапшин');
  await f.db.pool.query("INSERT INTO permission_assignments(project_id,role_id,user_id) VALUES($1,'member',$2)",[f.main.id,late.id]);
  await login(late.id);
  assert.equal((await response<Prompt>(await f.request(late,welcome),200)).id,role.id);
  assert.equal(await response(await f.request(f.outsider,welcome),200),null);
});

test('onboarding media is private to the assigned audience and draft previews stay administrative', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const campaign = await response<Campaign>(await f.request(f.admin,hub,'POST',{
    name:'Памятка участника',audience:{kind:'role',ids:['member']},steps:[step],
  }),201);
  const path = hub+'/'+campaign.id;
  function upload(bytes: Buffer, mime: string) {
    const form = new FormData();
    form.set('file',new Blob([new Uint8Array(bytes)],{type:mime}),'Инструкции');
    return fetch(f.base+path+'/assets',{method:'POST',headers:{
      cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
    },body:form});
  }
  await rejected(await upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),'image/png'),400,'INVALID_INPUT');
  const asset = await response<{id:string;contentType:string}>(await upload(png,'image/png'),201);
  assert.equal(asset.contentType,'image/png');
  const preview = await f.request(f.admin,path+'/assets/'+asset.id);
  assert.equal(preview.status,200);
  assert.equal(preview.headers.get('x-content-type-options'),'nosniff');
  assert.equal(preview.headers.get('cache-control'),'private, no-store');
  assert.match(preview.headers.get('content-security-policy') ?? '',/sandbox/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),png);
  const range = await fetch(f.base+path+'/assets/'+asset.id,{headers:{cookie:f.admin.cookie,range:'bytes=3-9'}});
  assert.equal(range.status,206);
  assert.equal(range.headers.get('content-range'),'bytes 3-9/'+png.length);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()),png.subarray(3,10));
  const outside = await fetch(f.base+path+'/assets/'+asset.id,{headers:{cookie:f.admin.cookie,range:'bytes=9999-'}});
  await rejected(outside,416,'INVALID_RANGE');
  assert.equal(outside.headers.get('content-range'),'bytes */'+png.length);
  await rejected(await f.request(f.member,path+'/assets/'+asset.id),403,'FORBIDDEN');
  const media = welcome+'/'+campaign.id+'/assets/'+asset.id;
  await rejected(await f.request(f.member,media),404,'NOT_FOUND');
  const edited = await response<Campaign>(await f.request(f.admin,path,'PUT',{
    revision:campaign.revision,name:'Памятка участника',audience:{kind:'role',ids:['member']},steps:[{...step,imageId:asset.id}],
  }),200);
  await response(await f.request(f.admin,path+'/publication','PUT',{revision:edited.revision,published:true}),200);
  await f.db.pool.query('UPDATE users SET last_login_at=clock_timestamp() WHERE id=ANY($1)',[[f.member.id,f.viewer.id]]);
  assert.equal((await f.request(f.member,media)).status,200);
  const hidden = await fetch(f.base+media,{headers:{cookie:f.viewer.cookie,range:'bytes=0-4'}});
  await rejected(hidden,404,'NOT_FOUND');
  assert.equal(hidden.headers.get('content-range'),null);
  await response(await f.request(f.admin,path+'/publication','PUT',{revision:edited.revision,published:false}),200);
  await rejected(await f.request(f.member,media),404,'NOT_FOUND');
  assert.equal(await response(await f.request(f.member,welcome),200),null);
  await response(await f.request(f.admin,path+'/publication','PUT',{revision:edited.revision,published:true}),200);
  assert.equal((await f.request(f.member,media)).status,200);
  await rejected(await f.request(f.member,welcome+'/'+campaign.id+'/assets/'+randomUUID()),404,'NOT_FOUND');
  await f.db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2 AND role='member'",[f.main.id,f.member.id]);
  await rejected(await f.request(f.member,media),404,'NOT_FOUND');
});

test('onboarding media accepts MP4 and WebM headers and rejects mismatched container brands', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const campaign = await response<Campaign>(await f.request(f.admin,hub,'POST',{
    name:'Видео о приёмке',audience:everyone,steps:[step],
  }),201);
  const path = hub+'/'+campaign.id+'/assets';
  function upload(bytes: Buffer, mime: string, name: string) {
    const form = new FormData();
    form.set('file',new Blob([new Uint8Array(bytes)],{type:mime}),name);
    return fetch(f.base+path,{method:'POST',headers:{
      cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
    },body:form});
  }
  const mp4 = Buffer.from('000000186674797069736f6d0000020069736f32617663310000000866726565','hex');
  const webm = Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102','hex');
  for (const [bytes, mime, name] of [
    [mp4,'video/mp4','Приёмка паллет.mp4'],
    [webm,'video/webm','Инструктаж смены.webm'],
  ] as const) {
    const asset = await response<{id:string;contentType:string}>(await upload(bytes,mime,name),201);
    assert.equal(asset.contentType,mime);
    const download = await f.request(f.admin,path+'/'+asset.id);
    assert.equal(download.status,200);
    assert.equal(download.headers.get('content-type'),mime);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),bytes);
  }

  const avif = Buffer.from(mp4);
  avif.write('avif',8);
  const conflictingBrand = Buffer.from(mp4);
  conflictingBrand.write('heic',16);
  const misalignedBrands = Buffer.from(mp4);
  misalignedBrands.writeUInt32BE(23,0);
  const nestedDocType = Buffer.from('1a45dfa38a4281874282847765626d','hex');
  const matroska = Buffer.from('1a45dfa38b4282886d6174726f736b61','hex');
  for (const [label, bytes, mime] of [
    ['AVIF with an MP4 compatible brand',avif,'video/mp4'],
    ['MP4 major brand with a HEIC compatible brand',conflictingBrand,'video/mp4'],
    ['misaligned ISO base media brand list',misalignedBrands,'video/mp4'],
    ['WebM DocType bytes inside another EBML element',nestedDocType,'video/webm'],
    ['Matroska DocType',matroska,'video/webm'],
    ['WebM declared as MP4',webm,'video/mp4'],
  ] as const) {
    await t.test(label, async () => {
      await rejected(await upload(bytes,mime,'Инструкция'),400,'INVALID_INPUT');
    });
  }
  const saved = await response<{items:{contentType:string}[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(saved.items.map(asset => asset.contentType).sort(),['video/mp4','video/webm']);
});
