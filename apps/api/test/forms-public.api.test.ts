import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {formUploadCaptchaHeader,type CaptchaChallenge,type FormTemplate} from '@taskcup/shared';
import {issuedChallenge,solveChallenge} from './fixtures/login-proof';
import {issueFixture,rejected,response} from './issues-fixture';

const taskcupOrigin='http://taskcup.test';
const feedbackOrigin='https://feedback.example.test';
const titleId=randomUUID();
const detailsId=randomUUID();
const answers={[titleId]:'Не работает считыватель на входе',[detailsId]:'Попробовали другой пропуск.\n'+ 'Отказ с красным индикатором. '.repeat(100)};
const email='ivan.novikov@example.test';

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const list='/projects/'+f.main.id+'/forms';
  const options=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const typeId=options.types.find(type=>!type.subtask)!.id;
  const define=(access:FormTemplate['access'],collector:FormTemplate['collector']=null)=>({
    name:'Запрос на ремонт',description:'Оборудование на площадке <img src=x onerror=alert(1)>',
    typeId,access,reporterId:access==='limited'?null:f.member.id,collector,
    fields:[{id:titleId,label:'Кратко',kind:'text',required:true,mapping:'title'},
      {id:detailsId,label:'Что произошло',kind:'textarea',required:false,mapping:'description'}],
  });
  const create=(access:FormTemplate['access'],collector?:FormTemplate['collector'])=>
    f.request(f.admin,list,'POST',define(access,collector)).then(r=>response<FormTemplate>(r,201));
  const request=(path:string,method='GET',body?:unknown,headers:Record<string,string>={})=>
    fetch(f.base+path,{method,headers:{origin:taskcupOrigin,'x-taskcup-request':'1','content-type':'application/json',...headers},
      body:body===undefined?undefined:JSON.stringify(body)});
  const share=(form:FormTemplate)=>'/forms/share/'+form.id;
  const solve=(path:string,headers?:Record<string,string>)=>
    request(path+'/captcha','POST',{},headers).then(issuedChallenge).then(solveChallenge);
  return {...f,list,define,create,request,share,solve,adminRequest:f.request};
}

test('limited links enforce issue creation while organization links admit a signed-in account without exposing issue metadata',async t=>{
  const f=await fixture(t);
  const limited=await f.create('limited');
  const organization=await f.create('organization');
  const path=f.share(limited);
  const org=f.share(organization);
  await rejected(await f.request(path),404,'NOT_FOUND');
  await rejected(await f.request('/forms/share/broken'),400,'INVALID_INPUT');
  await rejected(await f.request(f.share({...limited,id:randomUUID()})),404,'NOT_FOUND');
  await rejected(await f.request(f.share({...limited,id:randomUUID()}),'GET',undefined,{cookie:f.member.cookie}),404,'NOT_FOUND');
  await rejected(await f.request(path,'GET',undefined,{cookie:f.viewer.cookie}),403,'FORBIDDEN');
  const hidden=await response(await f.request(path,'GET',undefined,{cookie:f.outsider.cookie}),404);
  assert.deepEqual(hidden,await response(await f.request(f.share({...limited,id:randomUUID()}),'GET',undefined,{cookie:f.outsider.cookie}),404));

  const body=await response<Record<string,unknown>>(await f.request(path,'GET',undefined,{cookie:f.member.cookie}),200);
  assert.deepEqual(Object.keys(body).sort(),['access','description','fields','id','name','version']);
  assert.ok(!JSON.stringify(body).includes('mapping'));
  const input={answers,version:limited.version};
  await rejected(await f.request(path,'POST',{...input,answers:{[detailsId]:'Пусто'}},{cookie:f.member.cookie}),400,'INVALID_INPUT');
  const created=await response<{submitted:boolean;issueKey:string}>(await f.request(path,'POST',input,{cookie:f.member.cookie}),201);
  assert.match(created.issueKey,/^SHIP-\d+$/);
  await rejected(await f.request(org),404,'NOT_FOUND');
  await response(await f.request(org,'GET',undefined,{cookie:f.outsider.cookie}),200);
  assert.deepEqual(await response(await f.request(org,'POST',{...input,version:organization.version},{cookie:f.outsider.cookie}),201),{submitted:true});
  assert.equal((await f.db.pool.query('SELECT FROM issues')).rowCount,2);
  const {rows:[submitted]}=await f.db.pool.query<{key:string;author_id:string}>(`SELECT p.key||'-'||i.number AS key,i.author_id
    FROM issues i JOIN projects p ON p.id=i.project_id JOIN issue_forms r ON r.issue_id=i.id WHERE r.template_id=$1`,[organization.id]);
  assert.equal(submitted?.author_id,f.member.id);
  const issuePath='/issues/'+submitted!.key;
  const account=await response<{items:{submitter:{id:string;name:string}|null}[]}>(await f.adminRequest(f.viewer,issuePath+'/forms'),200);
  assert.equal(account.items[0]?.submitter?.id,f.outsider.id);
  const history=await response(await f.adminRequest(f.viewer,issuePath+'/history'),200);
  assert.ok(JSON.stringify(history).includes(f.outsider.id));

  type Operation={security?:object[];parameters?:{in:string;name:string;required:boolean}[];responses:Record<string,unknown>};
  const {paths}=await response<{paths:Record<string,Record<string,Operation>>}>(await f.request('/openapi.json'),200);
  assert.deepEqual(paths['/forms/share/{shareFormId}']?.get?.security,[{},{cookieAuth:[]}]);
  assert.ok(paths['/forms/share/{shareFormId}/captcha']?.post?.responses['429']);
  assert.ok(paths['/forms/collector/{collectorFormId}']?.get?.responses['200']);
  assert.ok(paths['/forms/collector/{collectorFormId}/submit']?.post?.responses['201']);
  const uploadHeader=(route:string)=>paths[route+'/submit-with-files']?.post?.parameters?.find(
    parameter=>parameter.in==='header' && parameter.name===formUploadCaptchaHeader);
  assert.equal(uploadHeader('/forms/share/{shareFormId}')?.required,false);
  assert.equal(uploadHeader('/forms/collector/{collectorFormId}')?.required,true);
});

test('public intake returns only a receipt, applies the current anonymous policy and spends each CAPTCHA at most once',async t=>{
  const f=await fixture(t);
  const form=await f.create('public');
  const other=await f.create('public');
  const path=f.share(form);
  const input={version:form.version,answers,email};
  const hidden=await response(await f.request(path),404);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  assert.deepEqual(await response(await f.request('/forms/share/'+randomUUID(),'GET',undefined,{cookie:f.member.cookie}),404),hidden);
  const info=await response<Record<string,unknown>>(await f.request(path),200);
  assert.ok(!JSON.stringify(info).includes(form.projectId));
  await rejected(await f.request(path,'POST',input),400,'CAPTCHA_REQUIRED');
  await rejected(await f.request(path,'POST',{...input,email:'сломанный'}),400,'INVALID_INPUT');
  const proof=await f.solve(path);
  await rejected(await f.request(f.share(other),'POST',{...input,captcha:proof}),400,'CAPTCHA_REQUIRED');
  const results=await Promise.all([0,1].map(()=>f.request(path,'POST',{...input,captcha:proof})));
  assert.deepEqual(results.map(r=>r.status).sort(),[201,400]);
  for (const result of results) {
    if (result.status===201) assert.deepEqual(await response(result,201),{submitted:true});
    else await rejected(result,400,'CAPTCHA_REQUIRED');
  }
  const {rows:[issue]}=await f.db.pool.query('SELECT title,author_id,type_id FROM issues WHERE project_id=$1',[f.main.id]);
  assert.deepEqual(issue,{title:answers[titleId],author_id:f.member.id,type_id:form.typeId});
  const {rows:[snapshot]}=await f.db.pool.query('SELECT answers,submitter_email,status FROM issue_forms WHERE template_id=$1',[form.id]);
  assert.deepEqual(snapshot,{answers,submitter_email:email,status:'submitted'});

  const allowedProof=await f.solve(path);
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([
    {blocks:['publicLinks'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[]},
  ])]);
  assert.deepEqual(await response(await f.request(path,'POST',{...input,captcha:allowedProof}),404),hidden);
  await f.db.pool.query("UPDATE policy_settings SET data_rules='[]'");
  const staleUpdate=await response<FormTemplate>(await f.adminRequest(f.admin,f.list+'/'+form.id,'PATCH',{
    ...f.define('public'),version:form.version,description:'Уточнение формы',
  }),200);
  await rejected(await f.request(path,'POST',{...input,captcha:allowedProof}),409,'FORM_CONFLICT');
  await rejected(await f.request(path,'POST',{...input,version:staleUpdate.version,captcha:allowedProof}),400,'CAPTCHA_REQUIRED');
  const beforeDisable=await f.solve(path);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.member.id]);
  assert.deepEqual(await response(await f.request(path,'POST',{...input,version:staleUpdate.version,captcha:beforeDisable}),404),hidden);
  assert.equal((await f.db.pool.query('SELECT FROM issues')).rowCount,1);
});

test('collector restricts embedding and sending to its current allowlist, with safe HTML and no share-link bypass',async t=>{
  const f=await fixture(t);
  const collector={buttonText:'Оставить <отзыв>',origins:[feedbackOrigin]};
  const form=await f.create('public',collector);
  const path='/forms/collector/'+form.id;
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const absent=await response(await f.request(path),404);
  assert.deepEqual(await response(await f.request(path,'GET',undefined,{referer:'https://feedback.example.test.attacker.test/'}),404),absent);
  assert.deepEqual(await response(await f.request(f.share(form)),404),absent);
  await rejected(await f.request(path+'/captcha','POST',{}),404,'NOT_FOUND');
  const widget=await f.request(path,'GET',undefined,{referer:feedbackOrigin+'/','accept-language':'ru-RU'});
  assert.equal(widget.status,200);
  assert.equal(widget.headers.get('x-frame-options'),null);
  assert.match(widget.headers.get('content-security-policy')??'',/frame-ancestors https:\/\/feedback\.example\.test(?:;|$)/);
  assert.match(widget.headers.get('cache-control')??'',/no-store/);
  const html=await widget.text();
  assert.match(html,/<html lang="ru">/);
  assert.match(html,/Оставить &lt;отзыв&gt;/);
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
  assert.ok(!html.includes(f.member.id));
  const grant=/data-collector-grant="([^"]+)"/.exec(html)?.[1];
  assert.ok(grant);
  const headers={'x-taskcup-collector':grant};
  await rejected(await f.request(path+'/captcha','POST',{}, {...headers,origin:'https://other.example.test'}),404,'NOT_FOUND');
  const proof=await f.solve(path,headers);
  assert.deepEqual(await response(await f.request(path+'/submit','POST',{version:form.version,answers,email,captcha:proof},headers),201),{submitted:true});
  const previous=await response<CaptchaChallenge>(await f.request(path+'/captcha','POST',{},headers),201);
  await response(await f.adminRequest(f.admin,f.list+'/'+form.id,'PATCH',{
    ...f.define('public',{...collector,origins:['https://different.example.test']}),version:form.version,
  }),200);
  const captcha=await solveChallenge(previous);
  assert.deepEqual(await response(await f.request(path+'/submit','POST',{version:form.version,answers,email,captcha},headers),404),absent);
  assert.deepEqual(await response(await f.request(path,'GET',undefined,{referer:feedbackOrigin+'/'}),404),absent);
});

test('only accepted CAPTCHA spends the project budget and an independent project can still admit submissions',async t=>{
  const previous=process.env.FORMS_PUBLIC_PROJECT_POSTS_PER_MINUTE;
  process.env.FORMS_PUBLIC_PROJECT_POSTS_PER_MINUTE='1';
  t.after(()=>{
    if (previous===undefined) delete process.env.FORMS_PUBLIC_PROJECT_POSTS_PER_MINUTE;
    else process.env.FORMS_PUBLIC_PROJECT_POSTS_PER_MINUTE=previous;
  });
  const f=await fixture(t);
  const primary=await f.create('public');
  const independent=await f.project('RETURNS');
  const {types}=await response<{types:{id:string;subtask:boolean}[]}>(
    await f.adminRequest(f.admin,'/projects/'+independent.id+'/issue-options'),200);
  const separate=await response<FormTemplate>(
    await f.adminRequest(f.admin,'/projects/'+independent.id+'/forms','POST',{
      ...f.define('public'),reporterId:f.admin.id,typeId:types.find(type=>!type.subtask)!.id,
    }),201);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const body={version:1,answers,email};
  const missingProof:Response[]=[];
  for (let attempt=0;attempt<3;attempt++)
    missingProof.push(await f.request(f.share(primary),'POST',body));
  const first=await f.solve(f.share(primary));
  assert.deepEqual(await response(await f.request(f.share(primary),'POST',{...body,captcha:first}),201),{submitted:true});
  for (const attempt of missingProof) await rejected(attempt,400,'CAPTCHA_REQUIRED');
  await rejected(await f.request(f.share(primary),'POST',{...body,captcha:first}),400,'CAPTCHA_REQUIRED');
  const next=await f.solve(f.share(primary));
  const started=performance.now();
  const overflow=await f.request(f.share(primary),'POST',{...body,captcha:next});
  assert.ok(performance.now()-started>=900);
  assert.ok(Number(overflow.headers.get('retry-after'))>=1);
  await rejected(overflow,429,'RATE_LIMITED');
  const captcha=await f.solve(f.share(separate));
  assert.deepEqual(await response(await f.request(f.share(separate),'POST',{...body,captcha}),201),{submitted:true});
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[independent.id])).rowCount,1);
});

test('CAPTCHA failures still count towards the visitor IP limit',async t=>{
  const previous=process.env.FORMS_PUBLIC_IP_POSTS_PER_MINUTE;
  process.env.FORMS_PUBLIC_IP_POSTS_PER_MINUTE='2';
  t.after(()=>{
    if (previous===undefined) delete process.env.FORMS_PUBLIC_IP_POSTS_PER_MINUTE;
    else process.env.FORMS_PUBLIC_IP_POSTS_PER_MINUTE=previous;
  });
  const f=await fixture(t);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const form=await f.create('public');
  const path=f.share(form);
  for (let attempt=0;attempt<2;attempt++)
    await rejected(await f.request(path,'POST',{version:form.version,answers,email}),400,'CAPTCHA_REQUIRED');
  const captcha=await f.solve(path);
  await rejected(await f.request(path,'POST',{version:form.version,answers,email,captcha}),429,'RATE_LIMITED');
});
