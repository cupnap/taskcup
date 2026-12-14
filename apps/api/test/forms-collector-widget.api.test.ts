import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {formUploadCaptchaHeader,type FormTemplate} from '@taskcup/shared';
import {issuedChallenge,solveChallenge} from './fixtures/login-proof';
import {issueFixture,rejected,response} from './issues-fixture';

const taskcup='http://taskcup.test';
const parent='https://feedback.example.test';
const field=randomUUID();

async function collector(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const {types}=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const template={name:'Отзыв о терминале',access:'public',reporterId:f.member.id,
    typeId:types.find(type=>!type.subtask)!.id,collector:{origins:[parent],buttonText:'Отзывы </script>'},
    fields:[{id:field,label:'Что случилось?',kind:'text',mapping:'title',required:true}]};
  const form=await response<FormTemplate>(await f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',template),201);
  const path='/forms/collector/'+form.id;
  const request=(route:string,method='GET',body?:unknown,headers:Record<string,string>={})=>
    fetch(f.base+route,{method,headers:{origin:taskcup,'x-taskcup-request':'1',
      ...(body instanceof FormData?{}:{'content-type':'application/json'}),...headers},
    body:body instanceof FormData || body===undefined?body:JSON.stringify(body)});
  return {...f,template,form,path,request};
}

test('collector script initializes a dialog only for an allowed parent and is never cached',async t=>{
  const f=await collector(t);
  const script=f.path+'/embed.js';
  const hidden=await f.request(script);
  assert.equal(hidden.headers.get('content-language'),'ru');
  assert.deepEqual(await response(hidden,404),{error:{code:'NOT_FOUND',message:'Ресурс не найден.'}});
  await rejected(await f.request(script,'GET',undefined,{referer:'https://feedback.example.test.invalid/'}),404,'NOT_FOUND');
  await rejected(await f.request('/forms/collector/broken/embed.js','GET',undefined,{referer:parent}),400,'INVALID_INPUT');
  const res=await f.request(script,'GET',undefined,{referer:parent+'/returns'});
  assert.equal(res.status,200);
  const source=await res.text();
  assert.match(source,/\.showModal\(/);
  assert.match(source,/TaskcupIssueCollector/);
  assert.doesNotMatch(source,/<\/script>/);
  assert.match(res.headers.get('content-type')??'',/application\/javascript/);
  assert.match(res.headers.get('vary')??'',/Referer/i);
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'),null);
});

test('anonymous collector responses use the site language unless a supported browser language is requested',async t=>{
  const f=await collector(t);
  const headers={referer:parent+'/returns'};
  const installed=await f.request(f.path,'GET',undefined,headers);
  assert.equal(installed.status,200);
  assert.match(await installed.text(),/<html lang="ru"/);
  const browser=await f.request(f.path,'GET',undefined,{...headers,'accept-language':'de-DE'});
  assert.equal(browser.status,200);
  assert.match(await browser.text(),/<html lang="de"/);
});

test('collector environment requires consent, stays within the allowlist, and writes only to the issue',async t=>{
  const f=await collector(t);
  const configured=await response<FormTemplate>(await f.request(
    '/projects/'+f.main.id+'/forms/'+f.form.id,'PATCH',{
      ...f.template,version:1,collector:{...f.template.collector,trigger:'custom',environment:['pageUrl','browser']},
    },{cookie:f.admin.cookie}),200);
  const widget=await f.request(f.path,'GET',undefined,{referer:parent+'/returns','accept-language':'en'});
  const html=await widget.text();
  assert.equal(widget.status,200,html);
  assert.match(html,/Include environment information/);
  const grant=/data-collector-grant="([^"]+)"/.exec(html)?.[1];
  assert.ok(grant);
  const headers={'x-taskcup-collector':grant,'accept-language':'en'};
  const captcha=await solveChallenge(await issuedChallenge(await f.request(f.path+'/captcha','POST',{},headers)));
  const payload={version:configured.version,answers:{[field]:'Сканер перестал считывать QR-коды'},email:'operator@example.test',captcha};
  const submit=(data:unknown)=>f.request(f.path+'/submit','POST',data,headers);
  await rejected(await submit({...payload,environment:{consent:false,pageUrl:parent+'/returns'}}),400,'INVALID_INPUT');
  await rejected(await submit({...payload,environment:{consent:true,os:'Linux'}}),400,'INVALID_INPUT');
  await rejected(await submit({...payload,environment:{consent:true,pageUrl:'https://elsewhere.example/returns'}}),400,'INVALID_INPUT');
  assert.deepEqual(await response(await submit({...payload,environment:{consent:true,browser:'Firefox',
    pageUrl:parent+'/returns?token=private#account'}}),201),{submitted:true});
  assert.deepEqual(await response(await submit(payload),400),{error:{code:'CAPTCHA_REQUIRED',message:'Complete the verification challenge before posting'}});
  const {rows:[issue]}=await f.db.pool.query<{environment:string}>('SELECT environment FROM issues WHERE project_id=$1',[f.main.id]);
  assert.equal(issue?.environment,'Page URL: '+parent+'/returns\nBrowser: Firefox');
  const next=await solveChallenge(await issuedChallenge(await f.request(f.path+'/captcha','POST',{},headers)));
  assert.deepEqual(await response(await submit({...payload,captcha:next}),201),{submitted:true});
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1 AND environment IS NULL',[f.main.id])).rowCount,1);
});

test('disabling and re-enabling a collector invalidates grants and challenges held by open dialogs',async t=>{
  const f=await collector(t);
  const fromParent={referer:parent+'/returns'};
  const script=f.path+'/embed.js';
  const templatePath='/projects/'+f.main.id+'/forms/'+f.form.id;
  const challenge=async ()=>{
    const page=await f.request(f.path,'GET',undefined,fromParent);
    assert.equal(page.status,200);
    const grant=/data-collector-grant="([^"]+)"/.exec(await page.text())?.[1];
    assert.ok(grant);
    const headers={'x-taskcup-collector':grant};
    return {headers,captcha:await solveChallenge(await issuedChallenge(await f.request(f.path+'/captcha','POST',{},headers)))};
  };
  const patch=(enabled:boolean,version:number)=>f.request(templatePath,'PATCH',{...f.template,enabled,version},{cookie:f.admin.cookie});
  const body={answers:{[field]:'Окно открылось до выключения формы'},email:'operator@example.test'};
  const opened=await challenge();
  const submit=(version:number,prepared:typeof opened)=>f.request(f.path+'/submit','POST',
    {...body,version,captcha:prepared.captcha},prepared.headers);
  await response(await patch(false,1),200);
  await rejected(await f.request(script,'GET',undefined,fromParent),404,'NOT_FOUND');
  await rejected(await submit(1,opened),404,'NOT_FOUND');
  await response(await patch(true,2),200);
  assert.equal((await f.request(script,'GET',undefined,fromParent)).status,200);
  await rejected(await submit(3,opened),404,'NOT_FOUND');
  const current=await challenge();
  await rejected(await submit(3,{...current,captcha:opened.captcha}),400,'CAPTCHA_REQUIRED');
  assert.deepEqual(await response(await submit(3,current),201),{submitted:true});
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
});

test('collector multipart requires both a current origin grant and a CAPTCHA header before accepting files',async t=>{
  const f=await collector(t);
  const fileId=randomUUID();
  const template=await response<FormTemplate>(await f.request('/projects/'+f.main.id+'/forms/'+f.form.id,'PATCH',{
    ...f.template,version:1,fields:[...f.template.fields,{id:fileId,kind:'attachment',label:'Снимок терминала',required:true}],
  },{cookie:f.admin.cookie}),200);
  for (const referer of [parent+'@other.example.test/',parent+'.other.example.test/','http://[::1']) {
    await rejected(await f.request(f.path,'GET',undefined,{referer}),404,'NOT_FOUND');
  }
  const page=await f.request(f.path,'GET',undefined,{referer:parent+'/returns'});
  const grant=/data-collector-grant="([^"]+)"/.exec(await page.text())?.[1];
  assert.ok(grant);
  const headers={'x-taskcup-collector':grant};
  const captcha=await solveChallenge(await issuedChallenge(await f.request(f.path+'/captcha','POST',{},headers)));
  const input={version:template.version,answers:{[field]:'Терминал завис при печати'},email:'shift@example.test'};
  const files=(submission:unknown)=>{
    const data=new FormData();
    data.append(fileId,new Blob(['Смена 3, терминал 2']),'Акт осмотра.txt');
    data.append('submission',JSON.stringify(submission));
    return data;
  };
  const path=f.path+'/submit-with-files';
  const proof={[formUploadCaptchaHeader]:JSON.stringify(captcha)};
  await rejected(await f.request(path,'POST',files(input),proof),404,'NOT_FOUND');
  await rejected(await f.request(path,'POST',files({...input,captcha}),headers),400,'CAPTCHA_REQUIRED');
  assert.deepEqual(await response(await f.request(path,'POST',files(input),{...headers,...proof}),201),{submitted:true});
  await rejected(await f.request(path,'POST',files(input),{...headers,...proof}),400,'CAPTCHA_REQUIRED');
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,1);
});
