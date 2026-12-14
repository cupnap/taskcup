import assert from 'node:assert/strict';
import {test} from 'node:test';
import {response} from './issues-fixture';
import {waitFor, remotePreview} from './import-remote-resume-fixture';

test('GitHub REST resumes 5000 issues and nested comment pages through rate limits and a 503 https://docs.github.com/en/rest/issues/comments', {timeout:300_000},async t => {
  // The first limit interrupts the second comment page, subsequent limits interrupt the larger download.
  const {f,url,job}=await remotePreview(t,100,2,true);
  await response(await f.request(f.member,url+'/run','POST'),202);
  assert.equal((await waitFor(f,f.member,url,j=>j.state==='completed')).created,5000);
  const {rows:[result]}=await f.db.pool.query<{comments:number;cached:number}>(`SELECT
    (SELECT count(*)::int FROM issue_comments c JOIN issues i ON i.id=c.issue_id WHERE i.project_id=$1) AS comments,
    (SELECT count(*)::int FROM integration_secrets WHERE namespace='import-remote-response' AND reference LIKE $2) AS cached`,
    [f.main.id,job.id+':%']);
  assert.deepEqual(result,{comments:5001,cached:0});
});
