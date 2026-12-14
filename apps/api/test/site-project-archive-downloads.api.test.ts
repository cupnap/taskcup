import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { get, type IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { siteProjectStreamEndSchema, siteProjectStreamHeaderSchema } from '@taskcup/shared';
import type { NextFunction, Request, Response as ServerResponse } from 'express';
import { createApp } from '../src/bootstrap';
import { IssueAttachments } from '../src/modules/issues';
import { issueFixture, rejected, response } from './issues-fixture';
import { transferPath } from './site-project-transfer-fixture';

const archivePath = (project:string) => transferPath(project)+'/archive?mode=project&stream=true';

async function verifyArchive(result:Response) {
  assert.equal(result.status,200);
  assert.equal(result.headers.get('content-disposition'),'attachment; filename="taskcup-SHIP-project.ndjson"');
  const lines = (await result.text()).trimEnd().split('\n');
  assert.equal(siteProjectStreamHeaderSchema.parse(JSON.parse(lines[0]!)).mode,'project');
  assert.equal(siteProjectStreamEndSchema.parse(JSON.parse(lines.at(-1)!)).records,lines.length-2);
  assert.match(lines.join('\n'),/Сверить опись по накладным 2026 года/);
}

async function attach(f:Awaited<ReturnType<typeof issueFixture>>,file:Blob) {
  const issue = await response<{key:string}>(await f.request(f.admin,f.list,'POST',{title:'Сверить опись по накладным 2026 года'}),201);
  const form = new FormData();
  form.set('file',file,'опись.txt');
  const attachment = await fetch(f.base+'/issues/'+issue.key+'/attachments',{
    method:'POST',body:form,headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},
  });
  await response(attachment,201);
}

test('project downloads have no one-use state across replicas, HEAD or Range',async t=>{
  const f = await issueFixture(t);
  const second = await createApp();
  t.after(()=>second.close());
  await second.listen(0,'127.0.0.1');
  const base = (await second.getUrl())+'/api';
  const path = archivePath(f.main.id);
  const headers = {cookie:f.admin.cookie};
  await rejected(await f.request(f.admin,archivePath('other')),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=other'),400,'INVALID_INPUT');
  const forbidden = await f.request(f.outsider,path);
  const absent = await f.request(f.outsider,archivePath(randomUUID()));
  assert.equal(forbidden.status,404);
  assert.equal(absent.status,404);
  assert.deepEqual(await forbidden.json(),await absent.json());
  await rejected(await f.request(f.viewer,path),403,'FORBIDDEN');
  await response(await f.request(f.admin,f.list,'POST',{title:'Сверить опись по накладным 2026 года'}),201);

  const head = await fetch(base+path,{method:'HEAD',headers});
  assert.equal(head.status,200);
  assert.equal(head.headers.get('content-disposition'),'attachment; filename="taskcup-SHIP-project.ndjson"');
  assert.equal(await head.text(),'');
  const range = await fetch(f.base+path,{headers:{...headers,Range:'bytes=0-1048575'}});
  assert.equal(range.status,416,'Ranges must be rejected explicitly');
  await rejected(range,416,'SITE_PROJECT_EXPORT_RANGE');
  const archives = await Promise.all([f.request(f.admin,path),fetch(base+path,{headers})]);
  for (const archive of archives) {
    assert.equal(archive.headers.get('accept-ranges'),'none');
    assert.equal(archive.headers.get('x-accel-buffering'),'no');
    await verifyArchive(archive);
  }
});

test('a stale export tab is told to refresh without exposing hidden projects',async t=>{
  const f = await issueFixture(t);
  await response(await f.request(f.admin,'/profile','PATCH',{language:'en'}),200);
  const legacy = (projectId:string) => transferPath(projectId)+'/archive-downloads';
  const mode = {mode:'project'};
  const path = legacy(f.main.id);
  const retired = await f.request(f.admin,path,'POST',mode);
  assert.equal(retired.status,409);
  assert.equal(retired.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await retired.json(),{error:{code:'CSRF_REJECTED',message:'Refresh the page and try again.'}});
  await rejected(await f.request(f.admin,legacy('other'),'POST',mode),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,path,'POST',{mode:'other'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,path,'POST',mode),403,'FORBIDDEN');
  const hidden = await f.request(f.outsider,path,'POST',mode);
  const missing = await f.request(f.outsider,legacy(randomUUID()),'POST',mode);
  assert.equal(hidden.status,404);
  assert.equal(missing.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
});

test('headers arrive before a stalled attachment, then the idle deadline closes the stream and retry works',
  {timeout:140_000},async t=>{
    const f = await issueFixture(t);
    const path = archivePath(f.main.id);
    await attach(f,new Blob(['Результаты сверки склада № 386']));
    let reportStarted!:(signal:AbortSignal)=>void;
    const stalled = new Promise<AbortSignal>(resolve=>{reportStarted = resolve;});
    const openFile = IssueAttachments.prototype.openFile;
    const source = t.mock.method(IssueAttachments.prototype,'openFile',async function(
      this:IssueAttachments,id:string,signal?:AbortSignal,snapshot = false,
    ){
      if (!snapshot) return openFile.call(this,id,signal,snapshot);
      assert.ok(signal,'The export snapshot must have a cancellation signal');
      signal.throwIfAborted();
      reportStarted(signal);
      await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));
      throw signal.reason;
    });
    try {
      const transfer = await fetch(f.base+path,{headers:{cookie:f.admin.cookie},signal:AbortSignal.timeout(105_000)});
      assert.equal(transfer.status,200);
      const reader = transfer.body!.getReader();
      assert.ok((await reader.read()).value?.length);
      const signal = await stalled;
      await assert.rejects(async ()=>{
        while (!(await reader.read()).done) { /* Read until the server closes the socket. */ }
      },{name:'TypeError'});
      assert.ok(signal.aborted,'idle close must cancel the attachment read');
    } finally { source.mock.restore(); }
    await verifyArchive(await f.request(f.admin,path));
  });

test('a client that stops reading releases the server connection at the export idle deadline',
  {timeout:130_000},async t=>{
    let reportClosed!:(finished:boolean)=>void;
    const closed = new Promise<boolean>(resolve=>{reportClosed = resolve;});
    const f = await issueFixture(t,async ()=>{
      const app = await createApp();
      app.use((req:Request,res:ServerResponse,next:NextFunction)=>{
        if (req.path.endsWith('/site-export/archive')) res.once('close',()=>reportClosed(res.writableFinished));
        next();
      });
      return app;
    });
    const file = Buffer.alloc(20*1024**2,65);
    await attach(f,new Blob([file]));
    const deadline = AbortSignal.timeout(105_000);
    const paused = await new Promise<IncomingMessage>((resolve,reject)=>{
      const connection = get(f.base+archivePath(f.main.id),{headers:{cookie:f.admin.cookie},signal:deadline},res=>{
        res.on('error',()=>undefined);
        res.once('data',()=>{res.pause();resolve(res);});
      });
      t.after(()=>connection.destroy());
      connection.once('error',reject);
    });
    assert.equal(paused.statusCode,200);
    const finished = await closed;
    assert.equal(finished,false,'a paused client must leave the archive unfinished');
    assert.equal(deadline.aborted,false,'the server must close before the client deadline');
    paused.destroy();
  });
