import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {request as httpRequest} from 'node:http';
import {inflateSync} from 'node:zlib';
import {test,type TestContext} from 'node:test';
import {fromBuffer,type ZipFile} from 'yauzl';
import {formUploadCaptchaHeader,type FormSubmission,type FormTemplate,type Issue,type IssueAttachment,type IssueForm} from '@taskcup/shared';
import {AttachmentStorage} from '../src/modules/issues/attachment-storage';
import {issuedChallenge,solveChallenge} from './fixtures/login-proof';
import {issueFixture,rejected,response} from './issues-fixture';

const origin='http://taskcup.test';
const content='Снимок с камеры у пролёта';
const fileName='Акт осмотра.txt';

async function workbookSheet(book:Buffer) {
  const zip=await new Promise<ZipFile>((resolve,reject)=>fromBuffer(book,{lazyEntries:true},(error,value)=>error?reject(error):resolve(value)));
  return new Promise<string>((resolve,reject)=>{
    zip.once('error',reject);
    zip.once('end',()=>reject(Error('The workbook sheet is missing')));
    zip.on('entry',entry=>{
      if (entry.fileName!=='xl/worksheets/sheet1.xml') {zip.readEntry();return;}
      zip.openReadStream(entry,(error,source)=>{
        if (error) {reject(error);return;}
        const bytes:Buffer[]=[];
        source.on('data',(chunk:Buffer)=>bytes.push(chunk));
        source.once('error',reject);
        source.once('end',()=>{zip.close();resolve(Buffer.concat(bytes).toString());});
      });
    });
    zip.readEntry();
  });
}

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const {types}=await response<{types:{id:string;subtask:boolean}[]}>(await f.request(f.admin,f.options),200);
  const typeId=types.find(type=>!type.subtask)!.id;
  const title=randomUUID(), files=randomUUID(), note=randomUUID();
  const create=(access:FormTemplate['access']='limited',required=false)=>f.request(f.admin,'/projects/'+f.main.id+'/forms','POST',{
    name:'Акт осмотра',typeId,access,reporterId:access==='public'?f.member.id:null,
    fields:[
      {id:title,label:'Тема',kind:'text',mapping:'title',required:true},
      {id:files,label:'Материалы осмотра',kind:'attachment',required},
      {id:note,label:'Показания',kind:'textarea'},
    ],
  }).then(res=>response<FormTemplate>(res,201));
  const issue=()=>f.request(f.member,f.list,'POST',{title:'Проверка терминала',typeId}).then(res=>response<Issue>(res,201));
  const upload=(path:string,body:FormData,cookie?:string,method='POST',captcha?:FormSubmission['captcha'])=>
    fetch(f.base+path,{method,body,headers:{
      origin,'x-taskcup-request':'1',...(cookie?{cookie}:{}),...(captcha?{[formUploadCaptchaHeader]:JSON.stringify(captcha)}:{}),
    }});
  return {...f,title,files,note,create,issue,upload};
}

test('attachment answers are confined to their work item and a copied form omits other-item files',async t=>{
  const f=await fixture(t);
  const form=await f.create();
  const one=await f.issue(), two=await f.issue();
  const body=new FormData();
  body.append('file',new Blob([content]),fileName);
  const attachment=await response<IssueAttachment>(await f.upload('/issues/'+one.key+'/attachments',body,f.member.cookie),201);
  const command={templateId:form.id,version:form.version,answers:{[f.files]:[attachment.id]}};
  await rejected(await f.request(f.member,'/issues/'+two.key+'/forms','POST',command),400,'INVALID_INPUT');
  const attached=await response<IssueForm>(await f.request(f.member,'/issues/'+one.key+'/forms','POST',command),201);
  const {items}=await response<{items:IssueForm[]}>(await f.request(f.viewer,'/issues/'+one.key+'/forms'),200);
  assert.deepEqual(items[0]?.answers[f.files],[attachment.id]);
  assert.deepEqual((items[0] as IssueForm & {attachments?:unknown[]}).attachments,[{id:attachment.id,name:fileName}]);
  const copy=await response<IssueForm>(await f.request(f.member,'/issues/'+two.key+'/forms/copy','POST',{
    sourceIssueKey:one.key,sourceFormId:attached.id,version:attached.version,
  }),201);
  assert.equal(copy.answers[f.files],undefined);
});

test('parallel edits with files persist exactly the attachment from the winning revision',async t=>{
  const f=await fixture(t);
  const form=await f.create();
  const issue=await f.issue();
  const path='/issues/'+issue.key+'/forms';
  const attached=await response<IssueForm>(await f.request(f.member,path,'POST',{templateId:form.id,version:form.version}),201);
  const editPath=path+'/'+attached.id+'/with-files';
  const send=(cookie:string,version:number,name:string)=>{
    const body=new FormData();
    body.append('submission',JSON.stringify({version,answers:{}}));
    body.append(f.files,new Blob([content]),name);
    return f.upload(editPath,body,cookie,'PATCH');
  };
  await rejected(await send(f.viewer.cookie,1,'Без права правки.txt'),403,'FORBIDDEN');
  await rejected(await send(f.member.cookie,2,'Просроченная версия.txt'),409,'FORM_CONFLICT');
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,0);
  const edits=await Promise.all([send(f.member.cookie,1,'Камера 1.txt'),send(f.member.cookie,1,'Камера 2.txt')]);
  assert.deepEqual(edits.map(edit=>edit.status).sort(),[200,409]);
  const accepted=await response<IssueForm>(edits.find(edit=>edit.ok)!,200);
  const {rows}=await f.db.pool.query<{id:string;name:string}>('SELECT id,name FROM issue_attachments WHERE issue_id=$1',[issue.id]);
  assert.equal(rows.length,1);
  assert.deepEqual(accepted.attachments,rows);
  assert.deepEqual(accepted.answers[f.files],[rows[0]?.id]);
  assert.equal(accepted.version,2);
});

test('anonymous multipart without CAPTCHA never stages or stores attachments',async t=>{
  const f=await fixture(t);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  const form=await f.create('public',true);
  const puts=t.mock.method(f.app.get(AttachmentStorage),'putSource');
  const path='/forms/share/'+form.id+'/submit-with-files';
  const early=await new Promise<{status?:number;connection?:string}>((resolve,reject)=>{
    const request=httpRequest(f.base+path,{method:'POST',headers:{origin,'x-taskcup-request':'1',
      'content-type':'multipart/form-data; boundary=deferred-upload','content-length':String(16*1024*1024)}},res=>{
      res.resume();
      res.once('end',()=>resolve({status:res.statusCode,connection:res.headers.connection}));
    });
    request.once('error',reject);
    request.setTimeout(5000,()=>request.destroy(Error('Server waited for the unauthenticated body')));
    request.flushHeaders();
  });
  assert.deepEqual(early,{status:400,connection:'close'});
  const body=new FormData();
  body.append('submission',JSON.stringify({version:form.version,answers:{[f.title]:'Снимки повреждений'},email:'shift@example.test'}));
  const bytes=new Blob([new Uint8Array(8*1024*1024)]);
  body.append(f.files,bytes,'Фотография поддона.bin');
  body.append(f.files,bytes,'Фотография накладной.bin');
  await rejected(await f.upload(path,body),400,'CAPTCHA_REQUIRED');
  assert.equal(puts.mock.callCount(),0);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,0);
});

test('public and project-share file submissions preserve bytes and enforce attachment policy and the single-use proof',async t=>{
  const f=await fixture(t);
  const publicForm=await f.create('public',true);
  const restricted=await f.create('limited',true);
  const path='/forms/share/'+publicForm.id;
  const challenge=()=>fetch(f.base+path+'/captcha',{method:'POST',
    headers:{origin,'x-taskcup-request':'1','content-type':'application/json'},body:'{}'}).then(issuedChallenge).then(solveChallenge);
  const data=(payload:unknown,field=f.files,value=content)=>{
    const body=new FormData();
    body.append('submission',JSON.stringify(payload));
    body.append(field,new Blob([value]),fileName);
    return body;
  };
  const required={version:publicForm.version,answers:{[f.title]:'Снимок с площадки'},email:'shift@example.test'};
  const receipt=(body:FormData,captcha?:FormSubmission['captcha'])=>f.upload(path+'/submit-with-files',body,undefined,'POST',captcha);
  const hiddenBody=await response(await receipt(data(required)),404);
  assert.deepEqual(await response(await f.upload('/forms/share/'+randomUUID()+'/submit-with-files',data(required)),404),hiddenBody);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await rejected(await receipt(data(required,randomUUID()),await challenge()),400,'INVALID_INPUT');
  const json=await fetch(f.base+path,{method:'POST',
    headers:{origin,'x-taskcup-request':'1','content-type':'application/json'},
    body:JSON.stringify({...required,answers:{...required.answers,[f.files]:[randomUUID()]}})});
  await rejected(json,400,'INVALID_INPUT');
  await f.db.pool.query('UPDATE issue_attachment_settings SET max_bytes=10');
  const oversize=await receipt(data(required),await challenge());
  assert.equal(oversize.status,413,await oversize.text());
  const combined=data(required,f.files,'123456');
  combined.append(f.files,new Blob(['789012']),fileName);
  const total=await receipt(combined,await challenge());
  assert.equal(total.status,413,await total.text());
  await f.db.pool.query('UPDATE issue_attachment_settings SET max_bytes=NULL');
  const proof=await challenge();
  const puts=t.mock.method(f.app.get(AttachmentStorage),'putSource');
  const [one,two]=await Promise.all([receipt(data(required),proof),receipt(data(required),proof)]);
  assert.deepEqual([one.status,two.status].sort(),[201,400]);
  assert.equal(puts.mock.callCount(),1);
  assert.deepEqual(await response(one.ok?one:two,201),{submitted:true});
  const {rows:[attachment]}=await f.db.pool.query<{id:string;key:string}>(`SELECT
    a.id,p.key||'-'||i.number AS key FROM issue_attachments a JOIN issues i ON i.id=a.issue_id JOIN projects p ON p.id=i.project_id`);
  const saved=await f.request(f.viewer,'/issues/'+attachment!.key+'/attachments/'+attachment!.id);
  assert.equal(saved.status,200);
  assert.equal(await saved.text(),content);
  const {items}=await response<{items:IssueForm[]}>(await f.request(f.viewer,'/issues/'+attachment!.key+'/forms'),200);
  assert.deepEqual(items[0]?.answers[f.files],[attachment!.id]);
  const restrictedPath='/forms/share/'+restricted.id+'/submit-with-files';
  const body={version:restricted.version,answers:{[f.title]:'Акт сотрудника'}};
  await rejected(await f.upload(restrictedPath,data(body),f.viewer.cookie),403,'FORBIDDEN');
  const created=await response<{issueKey:string}>(await f.upload(restrictedPath,data(body),f.member.cookie),201);
  assert.match(created.issueKey,/^SHIP-\d+$/);
  assert.equal((await f.db.pool.query('SELECT FROM issue_attachments')).rowCount,2);
});

test('form responses export as Cyrillic PDF and XLSX and obey form visibility',async t=>{
  const f=await fixture(t);
  const form=await f.create();
  const issue=await f.issue();
  const path='/issues/'+issue.key+'/forms';
  const value='=SUM(1,2) не формула';
  const item=await response<IssueForm>(await f.request(f.member,path,'POST',{
    templateId:form.id,version:form.version,answers:{[f.note]:value},
  }),201);
  const exportPath=path+'/'+item.id+'/export/';
  const pdf=await f.request(f.viewer,exportPath+'pdf?language=ru');
  assert.equal(pdf.status,200);
  assert.equal(pdf.headers.get('content-type'),'application/pdf');
  assert.match(pdf.headers.get('content-disposition')??'',/^attachment;/);
  const pdfBytes=Buffer.from(await pdf.arrayBuffer());
  assert.match(pdfBytes.toString('latin1',0,16),/^%PDF-/);
  assert.ok(pdfBytes.includes(Buffer.from('/ToUnicode')));
  const pdfText=pdfBytes.toString('latin1');
  const compressedStreams=[...pdfText.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].flatMap(match=>{
    try {return [inflateSync(Buffer.from(match[1]!, 'latin1')).toString()];}
    catch {return [];}
  });
  assert.ok(compressedStreams.some(stream=>stream.includes('begincmap') && /04[0-9a-f]{2}/i.test(stream)));
  const xlsx=await f.request(f.viewer,exportPath+'xlsx?language=ru');
  assert.equal(xlsx.status,200);
  assert.equal(xlsx.headers.get('content-type'),'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(xlsx.headers.get('cache-control')??'',/no-store/);
  const book=Buffer.from(await xlsx.arrayBuffer());
  assert.equal(book.readUInt32LE(0),0x04034b50);
  const sheet=await workbookSheet(book);
  assert.match(sheet,/Статус/);
  assert.match(sheet,/<c[^>]+s="2" t="inlineStr"><is><t[^>]*>=SUM\(1,2\) не формула<\/t>/);
  assert.doesNotMatch(sheet,/<f[ >]/);
  const hidden=await response(await f.request(f.outsider,exportPath+'pdf'),404);
  assert.deepEqual(hidden,await response(await f.request(f.viewer,path+'/'+randomUUID()+'/export/pdf'),404));
  await rejected(await f.request(f.viewer,exportPath+'csv'),400,'INVALID_INPUT');
});
