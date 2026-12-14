import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import {
  requestLimits, siteProjectImportJobSchema, siteProjectImportPreviewSchema, siteProjectStreamEndSchema, siteProjectStreamHeaderSchema,
  siteProjectStreamRecordSchema, siteProjectUploadSchema, type Issue, type SiteProjectImportJob, type SiteProjectStreamRecord,
  type SiteProjectUserMapping,
} from '@taskcup/shared';
import { response, type issueFixture } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
export const transferPath = (projectId:string) => '/projects/'+projectId+'/site-export';

export function projectSeedPool() {
  // Bulk fixture setup has its own connection and leaves the application timeouts in effect.
  return new Pool({connectionString:process.env.DATABASE_URL,options:'-c transaction_timeout=0'});
}

export async function uploadProject(f:Fixture,projectId:string) {
  const source = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project&stream=true');
  assert.equal(source.status,200,source.ok ? undefined : await source.text());
  assert.match(source.headers.get('content-type') ?? '',/application\/x-ndjson/);
  assert.ok(source.body);
  const lines = archiveLines(source.body);
  try {
    const header = siteProjectStreamHeaderSchema.parse((await lines.next()).value);
    const route = transferPath(projectId);
    const {revision} = await response<{revision:string}>(await f.request(f.admin,route+'/configuration-state'),200);
    const upload = siteProjectUploadSchema.parse(
      await response(await f.request(f.admin,route+'/uploads','POST',{revision,header}),201));
    const path = route+'/uploads/'+upload.id;
    let offset = 0;
    let bytes = 0;
    let records:SiteProjectStreamRecord[] = [];
    async function flush() {
      if (!records.length) return;
      const saved = siteProjectUploadSchema.parse(await response(await f.request(f.admin,path,'PUT',{offset,records}),200));
      offset += records.length;
      assert.deepEqual(saved,{id:upload.id,records:offset});
      records = [];
      bytes = 0;
    }
    for await (const value of lines) {
      const end = siteProjectStreamEndSchema.safeParse(value);
      if (end.success) {
        await flush();
        assert.equal(end.data.records,offset);
        assert.equal((await lines.next()).done,true,'Unexpected records after the completion marker');
        return {path,end:end.data,start:async () => siteProjectImportJobSchema.parse(
          await response(await f.request(f.admin,path+'/import','POST',end.data),202))};
      }
      const record = siteProjectStreamRecordSchema.parse(value);
      const size = Buffer.byteLength(JSON.stringify(record))+1;
      if (records.length===200 || bytes+size>requestLimits.jsonBytes-64) await flush();
      records.push(record);
      bytes += size;
    }
    return assert.fail('Project archive ended before its completion marker');
  } finally {
    await lines.return(undefined);
  }
}

export async function* archiveLines(body:ReadableStream<Uint8Array>):AsyncGenerator<unknown,void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let pending = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const lines = (pending+decoder.decode(chunk.value,{stream:true})).split('\n');
      pending = lines.pop()!;
      for (const line of lines) yield JSON.parse(line) as unknown;
    }
    pending += decoder.decode();
    if (pending) yield JSON.parse(pending) as unknown;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function projectImportStatus(f:Fixture,projectId:string,id:string) {
  return siteProjectImportJobSchema.parse(
    await response(await f.request(f.admin,transferPath(projectId)+'/imports/'+id),200));
}

export function waitForProjectImport(f:Fixture,projectId:string,id:string,timeout:number) {
  return waitFor<SiteProjectImportJob>('project import '+id,timeout,async () => {
    const job = await projectImportStatus(f,projectId,id);
    assert.notEqual(job.state,'failed',job.errorCode ?? 'Project import failed');
    return job.state==='completed' ? job : undefined;
  });
}

export async function waitFor<T>(description:string,timeout:number,check:()=>Promise<T|undefined>,interval=100):Promise<T> {
  const deadline = performance.now()+timeout;
  do {
    const found = await check();
    if (found!==undefined) return found;
    await delay(interval);
  } while (performance.now()<deadline);
  return assert.fail('Timed out waiting for '+description);
}

export async function uploadPeopleArchive(f:Fixture,archivedEmail?:string) {
  await f.db.pool.query("UPDATE users SET email_visibility='hidden',profile_visibility='private' WHERE id=$1",[f.member.id]);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка накладных по ночной смене'}),201);
  const path = '/issues/'+issue.key;
  await response(await f.request(f.member,path,'PATCH',{title:'Уточнённая сверка накладных'}),200);
  await response(await f.request(f.member,path+'/comments','POST',{body:'Подтверждаю приёмку без расхождений.'}),201);
  await response(await f.request(f.member,path+'/worklogs','POST',{
    seconds:1800,startedAt:'2026-11-27T18:00:00Z',comment:'Проверка сопроводительных документов',
  }),201);
  const content = 'Накладная № 42, вечерняя смена.';
  const form = new FormData();
  form.append('file',new Blob([content],{type:'text/plain'}),'накладная.txt');
  await response(await fetch(f.base+path+'/attachments',{
    method:'POST',body:form,headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},
  }),201);
  const exported = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=project&stream=true');
  assert.equal(exported.status,200);
  const lines = (await exported.text()).trimEnd().split('\n').map(line=>JSON.parse(line) as unknown);
  const header = siteProjectStreamHeaderSchema.parse(lines.shift());
  siteProjectStreamEndSchema.parse(lines.pop());
  const records = lines.map(line=>siteProjectStreamRecordSchema.parse(line));
  const sourceId = archivedEmail ? randomUUID() : f.member.id;
  if (archivedEmail) {
    for (const {kind,data} of records) {
      if (kind==='user' && data.id===f.member.id) Object.assign(data,{id:sourceId,email:archivedEmail});
      if (data.author===f.member.id) data.author = sourceId;
    }
  }
  const target = await f.project('IMPORT');
  const route = transferPath(target.id);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,route+'/configuration-state'),200);
  const {id} = await response<{id:string}>(await f.request(f.admin,route+'/uploads','POST',{revision,header}),201);
  const upload = route+'/uploads/'+id;
  await response(await f.request(f.admin,upload,'PUT',{offset:0,records}),200);
  const end = {end:true,records:records.length};
  const submit = (userMappings:SiteProjectUserMapping[] = []) => f.request(f.admin,upload+'/import','POST',{...end,userMappings});
  const preview = async () => siteProjectImportPreviewSchema.parse(await response(await f.request(f.admin,upload+'/preview','POST',end),200));
  const complete = async (mappings?:SiteProjectUserMapping[]) => {
    const job = siteProjectImportJobSchema.parse(await response(await submit(mappings),202));
    await waitForProjectImport(f,target.id,job.id,30_000);
  };
  const authors = async () => (await f.db.pool.query<{kind:string;id:string;active:boolean;email:string;status:string}>(`
    SELECT a.kind,u.id,u.active,u.email,u.status FROM issues i CROSS JOIN LATERAL (
      SELECT 'comment' AS kind,author_id AS id FROM issue_comments WHERE issue_id=i.id
      UNION ALL SELECT 'worklog',author_id FROM worklog_entries WHERE issue_id=i.id
      UNION ALL SELECT 'attachment',author_id FROM issue_attachments WHERE issue_id=i.id
      UNION ALL SELECT 'history',actor_id FROM issue_history WHERE issue_id=i.id AND field='title'
    ) a JOIN users u ON u.id=a.id WHERE i.project_id=$1 ORDER BY a.kind`,[target.id])).rows;
  return {...f,target,route,revision,submit,preview,complete,authors,sourceId,content};
}
