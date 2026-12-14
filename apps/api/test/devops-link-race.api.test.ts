import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devopsRecordSchema } from '@taskcup/shared';
import { AccessService } from '../src/core';
import { liveDevelopmentSignal, saveDevopsRecords } from '../src/modules/devops';
import { issueFixture, response } from './issues-fixture';
import { until } from './fixtures/webhooks';

function gate() {
  let open!: () => void;
  const ready = new Promise<void>(resolve=>{ open=resolve; });
  return {open,ready};
}

test('A metadata-only CI update preserves the live signal during a concurrent link read',async t=>{
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{
    title:'Проверить зависшую сборку терминала',
  }),201);
  const record = devopsRecordSchema.parse({kind:'build',provider:'jenkins',pipelineId:'dispatch',externalId:'843',
    sequence:1,displayName:'Сборка терминала',status:'failed',lastUpdated:new Date().toISOString(),issueKeys:[issue.key]});
  const access = f.app.get(AccessService);
  const write = (sequence:number,after?:()=>Promise<void>) => f.db.transaction(async tx=>{
    await saveDevopsRecords(tx,access,f.main.id,{id:f.admin.id},[{...record,sequence,displayName:'Сборка терминала '+sequence}]);
    await after?.();
  });
  await write(1);
  const {rows:[evidence]} = await f.db.pool.query<{id:string}>("SELECT id FROM devops_records WHERE external_id='843'");
  const staged = gate();
  const resume = gate();
  const update = write(2,async ()=>{
    staged.open();
    await resume.ready;
  });
  await Promise.race([staged.ready,update]);
  const read = f.db.transaction(({client})=>liveDevelopmentSignal(client,{
    projectId:f.main.id,issueId:issue.id,names:['devops.build.failed'],evidence:[{id:evidence!.id,revision:1}],
  },'devops.build.failed'));
  try {
    await until(async ()=>{
      const waiting = await f.db.pool.query(`
        SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
          AND query LIKE '%SELECT d.id FROM jsonb_to_recordset%'
      `);
      return waiting.rowCount ? true : undefined;
    },'The signal read did not wait for the metadata update');
  } finally {
    resume.open();
    await update;
    await read;
  }
  assert.equal(await read,true);
});
