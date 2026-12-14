import {setTimeout as delay} from 'node:timers/promises';
import type {IssueExportJob as Job} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

export const exportJobsPath = '/export/jobs';
export type ExportFixture = Awaited<ReturnType<typeof issueFixture>>;

export async function awaitExportJob(fixture: ExportFixture, owner: ExportFixture['viewer'], job: Job) {
  for (let attempt = 0; attempt < 250 && ['queued', 'running'].includes(job.state); attempt++) {
    await delay(40);
    job = await response<Job>(await fixture.request(owner, exportJobsPath + '/' + job.id), 200);
  }
  return job;
}
