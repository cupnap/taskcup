import {defaultMailPreferences} from '@taskcup/shared';
import {hashPassword} from '../../src/modules/users';
import {response} from '../issues-fixture';
import {mailFixture} from './mail-test';

type Fixture = Awaited<ReturnType<typeof mailFixture>>;

export const priorityQueueTables = [
  'mail_delivery','mail_delivery_queue_heads','mail_verified_addresses','query_filter_subscription_runs',
  'query_filter_subscriptions','permission_group_members','users',
] as const;

export async function verifiedPriorityRecipient(f:Fixture) {
  const inbox = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  await f.db.pool.query('UPDATE users SET password_hash=$2 WHERE id=$1',
    [f.member.id,await hashPassword('Фраза доступа для сменных операторов 42!')]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1',[f.member.id]);
  return inbox;
}

export async function seedDigestBacklog(f:Fixture,owners:number,quota:number) {
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Сводка складских накладных',q:'project = SHIP',share:{kind:'all'},
  }),201);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_groups(name) VALUES ('Сводки дежурных смен') RETURNING id");
  await f.db.pool.query("UPDATE directory_global_grants SET all_users=true WHERE action='permission-directory.subscriptions.manage'");
  const {rows} = await f.db.pool.query<{owner_id:string}>(`WITH owners AS (
    INSERT INTO users(email,name)
    SELECT 'priority-source-'||n||'@example.test','Склад '||n FROM generate_series(1,$2::int) n RETURNING id
  ), members AS (
    INSERT INTO permission_group_members(group_id,user_id) SELECT $5::uuid,id FROM owners UNION ALL SELECT $5::uuid,$1::uuid
  ), subscriptions AS (
    INSERT INTO query_filter_subscriptions(filter_id,owner_id,group_id,schedule,only_when_results)
    SELECT $4,id,$5,'{"kind":"daily","time":"08:00","timeZone":"Europe/Athens"}'::jsonb,false FROM owners RETURNING id,owner_id
  ), runs AS (
    INSERT INTO query_filter_subscription_runs(subscription_id,version,fanout_complete)
    SELECT id,1,true FROM subscriptions CROSS JOIN generate_series(1,$3::int) RETURNING id,subscription_id
  ), deliveries AS (
    INSERT INTO mail_delivery(user_id,notice_owner_id,notice_template,notice_reference,notice_verified_at)
    SELECT $1,s.owner_id,'query.filter-subscription',r.id::text,
      (SELECT verified_at FROM mail_verified_addresses WHERE user_id=$1)
    FROM runs r JOIN subscriptions s ON s.id=r.subscription_id
  ) SELECT id AS owner_id FROM owners`,[f.member.id,owners,quota,filterId,group!.id]);
  return rows.map(row=>row.owner_id);
}

export async function requestPriorityMail(f:Fixture,kind:'issue notification'|'password reset',email:string) {
  if (kind==='issue notification') return f.issue('Срочная отгрузка');
  await response(await f.request({id:'',cookie:''},'/auth/forgot-password','POST',{email}),202);
}
