import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessService } from '../src/core';
import { MailNotices } from '../src/modules/mail';
import { until } from './fixtures/webhooks';
import { issueFixture, response } from './issues-fixture';

test('a failed site backup queues one localized notice for its verified owner and rechecks current rights', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.member.id]]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1::uuid[])',
    [[f.admin.id,f.member.id]]);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/admin/site-export/backups','POST',{format:'xml'}),202);
  const publish = () => f.db.transaction(async tx => {
    await tx.client.query(`UPDATE site_export_backups SET state='failed',started_at=now(),finished_at=now(),
      error_code='BACKUP_FAILED' WHERE id=$1`,[id]);
    tx.publish({type:'site-export.backup.changed',payload:{id,format:'xml',state:'failed'}});
  });
  await publish();
  await publish();
  const template = 'site-export.backup-failed';
  const read = async () => (await f.db.pool.query('SELECT user_id FROM mail_delivery WHERE notice_template=$1 AND notice_reference=$2',
    [template,id])).rows;
  const queued = await until(async () => {
    const rows = await read();
    return rows.length ? rows : undefined;
  },'the site backup failure was queued in the shared mail worker',10000);
  assert.deepEqual(queued,[{user_id:f.admin.id}]);
  const notices = f.app.get(MailNotices);
  const access = f.app.get(AccessService);
  const render = async (cookie:string) => notices.render(template,id,(await access.authenticate(cookie,false))!,f.db.pool);
  assert.match((await render(f.admin.cookie))!.subject,/резервн/i);
  assert.equal(await render(f.member.cookie),undefined);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.admin.id]);
  assert.equal(await render(f.admin.cookie),undefined);
});

test('a completed configuration transfer queues a notice for its verified importer', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.admin.id]);
  const target = await f.project('NOTICE');
  const sourcePath = '/projects/'+f.main.id+'/site-export/archive?mode=configuration';
  const targetPath = '/projects/'+target.id+'/site-export';
  const archive = await response(await f.request(f.admin,sourcePath),200);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,targetPath+'/configuration-state'),200);
  const {id} = await response<{id:string}>(await f.request(f.admin,targetPath+'/import','POST',{archive,revision}),202);
  const template = 'site-export.import-completed';
  const job = await until(async()=> (await f.db.pool.query('SELECT user_id FROM mail_delivery WHERE notice_template=$1 AND notice_reference=$2',
    [template,id])).rows[0],'the project transfer notice reached the mail queue',10000);
  assert.deepEqual(job,{user_id:f.admin.id});
  const actor = (await f.app.get(AccessService).authenticate(f.admin.cookie,false))!;
  const message = await f.app.get(MailNotices).render(template,id,actor,f.db.pool);
  assert.match(message!.subject,/перенос проекта/i);
});
