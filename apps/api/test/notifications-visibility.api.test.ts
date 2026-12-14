import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { io } from 'socket.io-client';
import type { Issue, Notification, Page } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { EventBus } from '../src/core';
import { eventually } from './fixtures/mail-test';
import { issueFixture, response } from './issues-fixture';

test('notification pagination, counters and read actions treat a newly hidden issue as absent',async t=>{
  const f = await issueFixture(t);
  const list = (query = '') => f.request(f.member,'/notifications'+query).then(r=>response<Page<Notification>>(r,200));
  const count = () => f.request(f.member,'/notifications/unread-count').then(r=>response<{count:number}>(r,200));
  const create = (title:string) => f.request(f.admin,f.list,'POST',{title,assigneeId:f.member.id}).then(r=>response<Issue>(r,201));
  const visible = await create('Передать груз на открытую площадку');
  const hidden = await create('Расчёт штрафов по закрытому договору');
  const before = await eventually(async () => {
    const page = await list();
    return page.items.length===2 ? page : undefined;
  },'Both issue events must reach the recipient');
  const hiddenGroup = before.items.find(({issue})=>issue?.key===hidden.key)!;
  assert.equal((await count()).count,2);
  const {id:levelId} = await response<{id:string}>(await f.request(f.admin,
    '/projects/'+f.main.id+'/permission-levels','POST',{name:'Договоры руководства',principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId}),204);
  for (const query of ['?limit=1','?limit=1&unread=true']) {
    const page = await list(query);
    assert.deepEqual(page.items.map(({issue})=>issue?.key),[visible.key]);
    assert.equal(page.nextCursor,null);
  }
  assert.equal((await count()).count,1);
  const markRead = (id:string) => f.request(f.member,'/notifications/'+id+'/read','PATCH').then(r=>response(r,404));
  assert.deepEqual(await markRead(hiddenGroup.id),await markRead(randomUUID()));
  await response(await f.request(f.member,'/notifications/read-all','PATCH'),204);
  assert.equal((await count()).count,0);
  await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId:null}),204);
  assert.deepEqual((await list('?unread=true')).items,[hiddenGroup]);
});

test('a queued WebSocket notification invalidation is suppressed if the issue becomes hidden',async t=>{
  let resume = () => {};
  const barrier = new Promise<void>(resolve=>{resume=resolve;});
  let intercepted = false;
  let processed = 0;
  const f = await issueFixture(t,async () => {
    const app = await createApp();
    const bus = app.get(EventBus);
    const subscribe = bus.subscribe.bind(bus);
    t.mock.method(bus,'subscribe',(...[handler,config]:Parameters<EventBus['subscribe']>)=>subscribe(async (event,signal)=>{
      if (config.name==='websocket.projects' && !intercepted && event.type==='notification.changed') {
        intercepted = true;
        await barrier;
      }
      await handler(event,signal);
      if (config.name==='websocket.projects' && event.type==='notification.changed') processed++;
    },config));
    return app;
  });
  const socket = io(new URL(f.base).origin,{
    transports:['websocket'],reconnection:false,timeout:3000,
    extraHeaders:{cookie:f.member.cookie,origin:'http://taskcup.test'},
  });
  const changes:unknown[][] = [];
  socket.on('notification.changed',(...args:unknown[])=>changes.push(args));
  try {
    await new Promise<void>((resolve,reject)=>{
      socket.once('connect',resolve);
      socket.once('connect_error',reject);
    });
    assert.deepEqual(await socket.timeout(3000).emitWithAck('user.subscribe'),{ok:true});
    const create = (title:string) => f.request(f.admin,f.list,'POST',{title,assigneeId:f.member.id}).then(r=>response<Issue>(r,201));
    const hidden = await create('Сверка закрытого тарифа на погрузку');
    await eventually(async()=>intercepted || undefined,'The first notification must reach the WebSocket subscriber');
    const {id:levelId} = await response<{id:string}>(await f.request(f.admin,
      '/projects/'+f.main.id+'/permission-levels','POST',{name:'Закрытый тариф',principals:['role:admin']}),201);
    await response(await f.request(f.admin,'/issues/'+hidden.key+'/security','PUT',{levelId}),204);
    resume();
    const visible = await create('Согласовать открытый график погрузки');
    await eventually(async()=>{
      const {items} = await response<Page<Notification>>(await f.request(f.member,'/notifications'),200);
      return items.some(({issue})=>issue?.key===visible.key) || undefined;
    },'The second notification must reach the recipient');
    await eventually(async()=>processed>=2 || undefined,'Both invalidations must pass through the WebSocket subscriber');
    assert.deepEqual(await socket.timeout(3000).emitWithAck('user.subscribe'),{ok:true});
    assert.deepEqual(changes,[[]]);
  } finally {
    resume();
    socket.disconnect();
  }
});
