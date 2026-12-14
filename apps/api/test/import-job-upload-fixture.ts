import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {importJobSchema, type ImportJobInput} from '@taskcup/shared';
import {issueFixture, response, type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const excel = {
  version:1 as const,delimiter:';' as const,columns:[
    {index:0,header:'Тема',field:'title' as const},
    {index:1,header:'Описание',field:'description' as const},
    {index:2,header:'Код',field:'sourceId' as const},
    {index:3,header:'Срок',field:'dueDate' as const},
  ],
};

function upload(f:Fixture,user:IssueTestUser,route:string,input:ImportJobInput,text:string|Uint8Array) {
  const body = new FormData();
  body.set('file',new Blob([typeof text === 'string' ? text : Buffer.from(text)]),'задачи.csv');
  body.set('config',JSON.stringify(input));
  return fetch(f.base+route,{method:'POST',headers:{
    cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  },body});
}

async function status(f:Fixture,user:IssueTestUser,url:string,states:string[],timeout=30_000) {
  const until = Date.now()+timeout;
  let latest:unknown;
  while (Date.now()<until) {
    const job = importJobSchema.parse(await response(await f.request(user,url),200));
    latest = job;
    if (states.includes(job.state)) return job;
    assert.notEqual(job.state,'failed',JSON.stringify(job));
    await sleep(30);
  }
  const persisted = await f.db.pool.query("SELECT next_item,attempts FROM import_jobs WHERE id=$1",[url.split('/').at(-1)]);
  assert.fail('Import did not reach '+states.join('/')+': '+JSON.stringify({latest,persisted:persisted.rows}));
}

export {excel, upload, status};
