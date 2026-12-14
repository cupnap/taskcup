import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {importJobSchema} from '@taskcup/shared';
import {issueFixture,response,type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const routes = (f:Fixture) => '/projects/'+f.main.id+'/imports/jobs';

async function submit(f:Fixture,user:IssueTestUser,document:unknown,format:string,mode:string) {
  const form = new FormData();
  form.set('file',new Blob([JSON.stringify(document)]),'накладные.json');
  form.set('config',JSON.stringify({format,mode}));
  const job = importJobSchema.parse(await response(await fetch(f.base+routes(f),{
    method:'POST',headers:{cookie:user.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'},body:form,
  }),202));
  return routes(f)+'/'+job.id;
}

async function settle(f:Fixture,user:IssueTestUser,url:string) {
  for (const until=Date.now()+900_000;Date.now()<until;) {
    const job=importJobSchema.parse(await response(await f.request(user,url),200));
    if (['ready','completed','failed','cancelled'].includes(job.state)) return job;
    await sleep(100);
  }
  assert.fail('The import did not settle');
}

export {submit, settle};
