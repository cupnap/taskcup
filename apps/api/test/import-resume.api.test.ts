import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {test} from 'node:test';
import {Client} from 'pg';
import {importJobSchema} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {waitFor, remotePreview} from './import-remote-resume-fixture';

test('GitHub REST issue pages resume at the next page after the provider rate window C6', {timeout:300_000},async t => {
  const query = Client.prototype.query;
  let visitedBatches = 0;
  let receiptReads = 0;
  Client.prototype.query = function(this:Client, ...args:unknown[]) {
    const [statement,values] = args;
    if (typeof statement === 'string') {
      if (statement.includes('INSERT INTO import_remote_visited')) visitedBatches++;
      if (statement.includes('SELECT key_id,nonce,ciphertext,tag FROM integration_secrets') &&
          Array.isArray(values) && values[0] === 'import-remote-response') receiptReads++;
    }
    return (query as (...rest:unknown[])=>unknown).apply(this,args);
  } as typeof query;
  t.after(() => {Client.prototype.query=query;});
  await remotePreview(t,10,6,false);
  assert.equal(visitedBatches,10,'One visit lookup per provider issue page');
  assert.equal(receiptReads,0,'Read encrypted payloads only when their receipts exist');
});

test('GitHub REST requests each issue page once when successful responses advertise quota exhaustion C6', {timeout:300_000},async t => {
  await remotePreview(t,10,6,false,true);
});

test('A storage outage past the transfer retry budget keeps the issue batch and cursor C8', {timeout:180_000},async t => {
  const f=await issueFixture(t);
  await f.db.pool.query(`CREATE TABLE import_test_outage(active boolean NOT NULL);
    INSERT INTO import_test_outage VALUES(true);
    CREATE FUNCTION import_test_storage_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.number >= 193 AND (SELECT active FROM import_test_outage) THEN
          RAISE EXCEPTION 'fixture storage outage' USING ERRCODE='58030';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER import_test_storage_failure BEFORE INSERT ON issues FOR EACH ROW EXECUTE FUNCTION import_test_storage_failure()`);
  const base=`/projects/${f.main.id}/imports/jobs`;
  const data=Array.from({length:576},(_,i)=>({sourceId:'dispatch-'+(i+1),title:'Груз '+(i+1)}));
  const form=new FormData();
  form.set('config',JSON.stringify({format:'json',mode:'import'}));
  form.set('file',new Blob([JSON.stringify({issues:data})]),'dispatch.json');
  const uploaded=await fetch(f.base+base,{method:'POST',body:form,headers:{
    cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1',
  }});
  const job=importJobSchema.parse(await response(uploaded,202));
  const url=base+'/'+job.id;
  await waitFor(f,f.member,url,j=>j.state==='importing' && j.processed>=192);
  await sleep(60_000);
  const during=importJobSchema.parse(await response(await f.request(f.member,url),200));
  assert.equal(during.processed,192);
  assert.equal(during.report?.problemCount,0);
  await f.db.pool.query('UPDATE import_test_outage SET active=false');
  const done=await waitFor(f,f.member,url,j=>j.state==='completed');
  assert.equal(done.created,576);
  assert.equal(done.report?.problemCount,0);
});
