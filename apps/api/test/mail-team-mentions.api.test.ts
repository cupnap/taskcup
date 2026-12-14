import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultMailPreferences,type Issue} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually,mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('team mentions send one mail through GreenMail and omit recipients without issue access', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const preferences = {...defaultMailPreferences,timing:'immediate'} as const;
  const reader = await f.recipient(f.member,preferences);
  const outsider = await f.recipient(f.outsider,preferences);
  const team = await response<{id:string;name:string}>(await f.request(f.admin,'/teams','POST',{
    name:'<Смена курьеров>',
  }),201);
  for (const person of [f.member,f.outsider])
    await response(await f.request(f.admin,'/teams/' + team.id + '/members/' + person.id,'PUT'),200);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Согласовать отгрузку на терминале',
  }),201);
  const token = '@[team:' + team.id + ']';
  await response(await f.request(f.admin,'/issues/' + issue.key + '/comments','POST',{
    body:'График передан ' + token + '. Подтвердите получение, ' + token + '.',
  }),201);
  const message = await eventually(async () => (await readMailbox(reader))[0],'Team mention did not reach GreenMail');
  assert.match(message.subject ?? '',/Согласовать отгрузку на терминале/u);
  assert.ok(message.text?.includes('@' + team.name));
  assert.ok(String(message.html).includes('&lt;Смена курьеров&gt;') && !String(message.html).includes(team.name));
  assert.ok(!message.text?.includes(token));
  assert.equal((await readMailbox(reader)).length,1);
  assert.deepEqual(await readMailbox(outsider),[]);
  assert.deepEqual((await f.queue(issue.id)).map(({user_id}) => user_id),[f.member.id]);
});

test('a team mention node in a rich comment notifies team members and shows the team name in mail', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const reader = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  const team = await response<{id:string;name:string}>(await f.request(f.admin,'/teams','POST',{name:'Ночная смена склада'}),201);
  await response(await f.request(f.admin,'/teams/' + team.id + '/members/' + f.member.id,'PUT'),200);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Принять паллеты после 22:00'}),201);
  const body = {type:'doc',version:1,content:[{type:'paragraph',content:[
    {type:'text',text:'Примите груз, '},{type:'mention',attrs:{id:team.id,kind:'team'}},{type:'text',text:'.'},
  ]}]};
  await response(await f.request(f.admin,'/issues/' + issue.key + '/comments','POST',{body}),201);
  const message = await eventually(async () => (await readMailbox(reader))[0],'Rich team mention did not reach GreenMail');
  assert.ok(message.text?.includes('Примите груз, @' + team.name + '.'),message.text);
  assert.ok(!message.text?.includes(team.id));
  assert.deepEqual((await f.queue(issue.id)).map(({user_id}) => user_id),[f.member.id]);
});
