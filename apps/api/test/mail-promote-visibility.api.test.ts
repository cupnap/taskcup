import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultMailPreferences } from '@taskcup/shared';
import { MailSettings } from '../src/modules/mail/settings';
import { readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { response } from './issues-fixture';

for (const timing of ['immediate','daily'] as const) {
  test('mail rechecks non-comment issue visibility at DATA promotion ('+timing+')',async t=>{
    const f = await mailFixture(t);
    const inbox = await f.recipient(f.member,timing==='daily' ? {...defaultMailPreferences,digest:'daily'} :
      {...defaultMailPreferences,timing:'immediate'});
    const {id:levelId} = await response<{id:string}>(await f.request(f.admin,
      '/projects/'+f.main.id+'/permission-levels','POST',{name:'Расчёты только для руководителей',principals:['role:admin']}),201);
    const settings = f.app.get(MailSettings);
    const recipientFormat = settings.recipientFormat.bind(settings);
    let resume = () => {};
    const barrier = new Promise<void>(resolve=>{resume=resolve;});
    let paused = false;
    t.mock.method(settings,'recipientFormat',async (...args:Parameters<MailSettings['recipientFormat']>)=>{
      if (args[0]===f.member.id && !paused) {
        paused = true;
        await barrier;
      }
      return recipientFormat(...args);
    });
    const hiddenTitle = 'Закрытая смета рейса 490 для руководителя';
    const visibleTitle = 'Открытый график выдачи за вторник';
    await f.configureSmtp();
    const hidden = await f.issue(hiddenTitle);
    const visible = timing==='daily' ? await f.issue(visibleTitle) : undefined;
    try {
      if (visible) await eventually(async () => {
        const {rowCount} = await f.db.pool.query(`
          SELECT DISTINCT d.id FROM mail_delivery d JOIN mail_digest_items i ON i.delivery_id=d.id
          JOIN mail_source_events e ON e.digest_id=i.source_id CROSS JOIN LATERAL jsonb_array_elements(e.digest_items) item
          WHERE d.user_id=$1 AND d.digest AND item->>'issueId'=ANY($2::text[])
          GROUP BY d.id HAVING count(DISTINCT item->>'issueId')=2`,[f.member.id,[hidden.id,visible.id]]);
        return rowCount===1 || undefined;
      },'Both issues must be queued in the same digest');
      await f.db.pool.query('UPDATE mail_delivery SET available_at=clock_timestamp() WHERE user_id=$1 AND digest',[f.member.id]);
      await eventually(async () => paused || undefined,'SMTP DATA did not reach the post-render barrier');
      await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId}),204);
    } finally { resume(); }
    const state = await eventually(async ()=>{
      const {rows:[row]} = await f.db.pool.query<{state:string}>(`
        SELECT state FROM mail_delivery WHERE user_id=$1 AND state IN ('sent','skipped')
          AND (issue_id=$2 OR ($3 AND digest))`,[f.member.id,hidden.id,!!visible]);
      return row?.state;
    },'Notification delivery did not finish');
    const received = await readMailbox(inbox);
    assert.ok(received.every(message=>!message.subject?.includes(hiddenTitle) &&
      !message.text?.includes(hiddenTitle) && !String(message.html).includes(hiddenTitle)),
      'a rendered message still carried the issue that became hidden');
    assert.equal(state,visible ? 'sent' : 'skipped');
    if (visible) assert.ok(received.some(message=>message.text?.includes(visibleTitle)));
  });
}
