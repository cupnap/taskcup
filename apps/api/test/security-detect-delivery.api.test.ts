import assert from 'node:assert/strict';
import {detectionSettingsSchema,type DetectionKind,type Issue} from '@taskcup/shared';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {MailNotices} from '../src/modules/mail';
import {issueFixture,response} from './issues-fixture';
import {deliveries,until,webhookReceiver,withWebhookEnv} from './fixtures/webhooks';

const alertEvent = 'security-detect.alert.changed';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function publishAlert(f:Fixture,id:string,kind:DetectionKind,issue?:Issue) {
  await f.db.transaction(async tx=>{
    await tx.client.query(`INSERT INTO security_detect_alerts(id,kind,severity,correlation_key,project_id,issue_id,evidence)
       VALUES($1::uuid,$2,'high',$1::uuid::text,$3,$4,$5)`,[id,kind,issue?.projectId,issue?.id,
         {count:1,classifications:kind==='dlp'?['accessToken']:[]}]);
    tx.publish({type:alertEvent,payload:{id,kind,severity:'high',status:'open'}});
  });
}

test('Slack and Teams workflow hooks keep destination credentials private and use the authorized retry queue (docs.slack.dev/messaging/sending-messages-using-incoming-webhooks and learn.microsoft.com/connectors/teams)',async t=>{
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'25',APP_ORIGIN:'http://taskcup.test'});
  const requests:{path:string;body:Record<string,unknown>}[] = [];
  const sink = createServer((req,res)=>{
    const chunks:Buffer[] = [];
    req.on('data',(chunk:Buffer)=>chunks.push(chunk));
    req.on('end',()=>{
      const path = req.url ?? '/';
      requests.push({path,body:JSON.parse(Buffer.concat(chunks).toString()) as Record<string,unknown>});
      const retry = path.startsWith('/slack') && requests.filter(r=>r.path===path).length===1;
      res.writeHead(retry?503:200).end(path);
    });
  });
  await new Promise<void>(resolve=>sink.listen(0,'127.0.0.1',resolve));
  t.after(()=>{
    sink.closeAllConnections();
    return new Promise<void>(resolve=>sink.close(()=>resolve()));
  });
  const address = sink.address();
  assert.ok(address && typeof address==='object');
  const origin = 'http://127.0.0.1:'+address.port;
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const event = alertEvent;
  const sysRoute = '/admin/webhooks';
  const secretMarker = 'секрет-только-в-хранилище';
  const destination = (transport:string)=>origin+'/'+transport+'?sig='+encodeURIComponent(secretMarker);
  await response(await f.request(f.admin,'/projects/'+f.main.id+'/webhooks','POST',{
    transport:'slack',name:'Направление на склад',url:destination('slack'),events:[event],
  }),400);
  await response(await f.request(f.admin,sysRoute,'POST',{
    transport:'teams',name:'Чат безопасности',url:destination('teams'),events:['issue.updated'],
  }),400);
  const hookIds:string[] = [];
  for (const transport of ['slack','teams']) {
    const cfg = {transport,name:'Направление инцидентов '+transport,url:destination(transport),events:[event]};
    const {item,secret} = await response<{item:{id:string;url:string;transport:string;version:string};secret:null}>(
      await f.request(f.admin,sysRoute,'POST',cfg),201);
    assert.equal(item.url,origin);
    assert.equal(item.transport,transport);
    assert.equal(secret,null);
    hookIds.push(item.id);
    const hook = sysRoute+'/'+item.id;
    await response(await f.request(f.admin,hook,'PATCH',{name:'Старый вариант'}),400);
    await response(await f.request(f.admin,hook,'PATCH',{name:cfg.name,version:item.version}),200);
    await response(await f.request(f.admin,hook,'PATCH',{name:'Старый вариант',version:item.version}),409);
  }
  const id = crypto.randomUUID();
  await publishAlert(f,id,'permissionChange');
  await until(()=>requests.filter(r=>r.path.startsWith('/slack')).length>=2 && requests.some(r=>r.path.startsWith('/teams'))
    ? true : undefined,'redelivered Slack alert and Teams Adaptive Card');
  const slack = requests.find(req=>req.path.startsWith('/slack'))!;
  const detailUrl = 'http://taskcup.test/admin/security-detect/alerts/'+id;
  assert.equal(typeof slack.body.text,'string');
  assert.ok(JSON.stringify(slack.body).includes(detailUrl));
  const teams = requests.find(req=>req.path.startsWith('/teams'))!;
  assert.equal(teams.body.type,'message');
  assert.match(JSON.stringify(teams.body),/application\/vnd\.microsoft\.card\.adaptive/);
  assert.ok(JSON.stringify(teams.body).includes(detailUrl));
  for (const hook of hookIds) {
    const url = sysRoute+'/'+hook;
    const item = await until(async()=>{
      const {items} = await response<{items:{id:string;status:string}[]}>(await f.request(f.admin,url+'/deliveries'),200);
      return items.find(row=>row.status==='delivered');
    },'successful chat attempt');
    const detail = await response(await f.request(f.admin,url+'/deliveries/'+item.id),200);
    assert.ok(!JSON.stringify(detail).includes(secretMarker));
    assert.ok(!JSON.stringify(detail).includes(encodeURIComponent(secretMarker)));
    assert.ok(!JSON.stringify(await response(await f.request(f.admin,url),200)).includes('?sig='));
  }
});

test('changing issue security during retry suppresses the queued alert and hides its journal entry',async t=>{
  withWebhookEnv(t,{WEBHOOK_RETRY_BASE_MS:'1000'});
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const id = crypto.randomUUID();
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сверка заявки в закрытом отделе'}),201);
  const levels = '/projects/'+f.main.id+'/permission-levels';
  const level = await response<{id:string}>(await f.request(f.admin,levels,'POST',{
    name:'Закрытое подразделение',principals:['user:'+f.admin.id],
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  const sink = await webhookReceiver(t,({body,reply})=>{
    reply.writeHead(body.objects.some(object=>'id' in object && object.id===id)?503:204).end();
  });
  const {item} = await response<{item:{id:string}}>(await f.request(f.admin,'/admin/webhooks','POST',{
    name:'Журнал оповещений отдела',url:sink.url,events:[alertEvent],
  }),201);
  await publishAlert(f,id,'dlp',issue);
  const request = await until(()=>sink.requests.find(req=>req.body.objects.some(object=>'id' in object && object.id===id)),
    'initial authorized security event');
  const failed = await until(async()=> (await deliveries(f,item.id)).find(row=>row.event_id===request.body.id && row.status==='retry'),
    'retry after receiver outage');
  await response(await f.request(f.admin,levels+'/'+level.id,'PATCH',{principals:['user:'+f.member.id]}),200);
  const journal='/admin/webhooks/'+item.id+'/deliveries/';
  const invisible = await response(await f.request(f.admin,journal+failed.id),404);
  assert.deepEqual(invisible,await response(await f.request(f.admin,journal+crypto.randomUUID()),404));
  await until(async()=> (await deliveries(f,item.id)).find(row=>row.id===failed.id && row.status==='skipped'),'skip revoked alert');
  assert.equal(sink.requests.filter(req=>req.body.id===request.body.id).length,1);
});

test('security alert email uses verified recipients, deduplicates replay, and rechecks administrator access before delivery',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.member.id]]);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=ANY($1::uuid[])',
    [[f.admin.id,f.member.id]]);
  const settings = '/admin/security-detect/settings';
  const current = detectionSettingsSchema.parse(await response(await f.request(f.admin,settings),200));
  await response(await f.request(f.admin,settings,'PUT',{...current,recipientIds:[f.member.id,f.admin.id]}),200);
  await f.db.pool.query('DELETE FROM mail_verified_addresses WHERE user_id=$1',[f.admin.id]);
  const id = crypto.randomUUID();
  await publishAlert(f,id,'massDelete');
  const rows = async () => (await f.db.pool.query<{user_id:string}>(`SELECT user_id FROM mail_delivery
    WHERE notice_template='security-detect.alert' AND notice_reference=$1`,[id])).rows;
  const requested = await until(async()=>{
    const found = await rows();
    return found.length ? found : undefined;
  },'verified alert email entered the queue');
  assert.deepEqual(requested,[{user_id:f.member.id}]);
  const notices = f.app.get(MailNotices);
  const person = {id:f.member.id,sysadmin:true,sessionId:'',language:'ru'} as const;
  const available = await notices.render('security-detect.alert',id,person,f.db.pool);
  assert.match(available?.text ?? '',/Массовое удаление/);
  assert.ok(available?.text.includes('/admin/security-detect/alerts/'+id));
  await f.db.transaction(async tx=>tx.publish({type:alertEvent,payload:{id,kind:'massDelete',severity:'high',status:'open'}}));
  await until(async()=>{
    const found = await f.db.pool.query(`SELECT FROM outbox_consumers c WHERE c.consumer='security-detect.mail'
      AND NOT EXISTS (SELECT FROM outbox_events e WHERE e.type=$1 AND e.payload->>'id'=$2
        AND (e.writer_xid,e.position)>(c.writer_xid,c.position))`,[alertEvent,id]);
    return found.rowCount?true:undefined;
  },'mail subscriber completed replay');
  assert.deepEqual(await rows(),requested);
  await f.db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1',[f.member.id]);
  assert.equal(await notices.render('security-detect.alert',id,person,f.db.pool),undefined);
});
