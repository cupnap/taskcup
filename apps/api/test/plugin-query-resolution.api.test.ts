import assert from 'node:assert/strict';
import {createHmac,hkdfSync} from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { Issue, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';

test('a custom TQL function runs once per argument set on cache miss and filters results by visibility', async t => {
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Сборный груз в Великий Новгород'}),201);
  const next=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Контейнер в Великий Новгород'}),201);
  const other=await f.project('FAR',f.outsider);
  const foreign=await response<Issue>(await f.request(f.outsider,'/projects/'+other.id+'/issues','POST',{title:'Закрытая отгрузка'}),201);
  const invocations:{version:string;arguments:string[];path:string}[]=[];
  let sharedSecret:string|undefined;
  let issueIds=[issue.id];
  const remote=createServer(async (req,res)=>{
    const chunks:Buffer[]=[];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const raw=Buffer.concat(chunks).toString('utf8');
    if (req.url==='/lifecycle/installed') sharedSecret=JSON.parse(raw).sharedSecret;
    if (req.url?.startsWith('/lifecycle/')) return res.writeHead(204).end();
    if (req.url!=='/query-functions/route' && req.url!=='/lookup/delivery') return res.writeHead(404).end();
    const stamp=/^t=(\d+),v1=[a-f0-9]{64}$/.exec(req.headers['x-taskcup-signature']?.toString()??'')?.[1];
    if (!stamp || !sharedSecret) return res.writeHead(401).end();
    const key=Buffer.from(hkdfSync('sha256',sharedSecret,'','taskcup/plugins/v1/query',32));
    const expected='t='+stamp+',v1='+createHmac('sha256',key).update(stamp+'.'+raw).digest('hex');
    if (req.headers['x-taskcup-signature']!==expected) return res.writeHead(401).end();
    invocations.push({...JSON.parse(raw),path:req.url});
    const args=invocations.at(-1)?.arguments;
    if (args?.[0]==='Зависший расчёт') return;
    if (args?.[0]==='Закрытый груз') return res.writeHead(200).end(JSON.stringify({issueIds:[foreign.id]}));
    res.writeHead(200).end(JSON.stringify({issueIds}));
  });
  await new Promise<void>(resolve=>remote.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    remote.closeAllConnections();
    await new Promise<void>(resolve=>remote.close(()=>resolve()));
  });
  const address=remote.address();
  assert.ok(address && typeof address==='object');
  const manifest={schemaVersion:1,key:'route-resolver',name:'Маршрутизация грузов',author:'Терминал',
    description:'Вычисляет маршрут по названию пункта назначения',version:'1.0.0',kind:'remote',
    baseUrl:'http://127.0.0.1:'+address.port,scopes:['write'],modules:[],events:[],
    queryFunctions:[{key:'route',arguments:['destination']}]};
  async function deploy(version:string,expectedVersion?:string,path?:string) {
    const job=await response<{id:string}>(await f.request(f.admin,'/admin/plugins','POST',{
      manifest:{...manifest,version,queryFunctions:[{...manifest.queryFunctions[0],path}]},
      projectId:f.main.id,consent:true,expectedVersion,
    }),202);
    const final=await until(async()=>{
      const state=await response<{status:string}>(await f.request(f.admin,'/admin/plugins/operations/'+job.id),200);
      return state.status==='pending'?undefined:state;
    },'app activated');
    assert.equal(final.status,'done');
  }
  await deploy('1.0.0');
  const search=(args:string[],operator='IN')=>'/query/search?'+new URLSearchParams({
    q:`key ${operator} route-resolver.route(${args.map(value=>JSON.stringify(value)).join(',')}) ORDER BY key`,
  });
  await rejected(await f.request(f.viewer,search([])),400,'TQL_INVALID');
  await rejected(await f.request(f.outsider,search(['Великий Новгород'])),400,'TQL_INVALID');
  assert.equal(invocations.length,0);
  const found=await Promise.all([f.viewer,f.member].map(async actor=>
    response<Page<Issue>>(await f.request(actor,search(['Великий Новгород'])),200)));
  assert.deepEqual(found.map(page=>page.items.map(row=>row.id)),[[issue.id],[issue.id]]);
  assert.equal(invocations.length,1);
  assert.deepEqual(invocations[0]?.arguments,['Великий Новгород']);
  assert.equal(invocations[0]?.path,'/query-functions/route');
  const negated=await response<Page<Issue>>(await f.request(f.viewer,search(['Великий Новгород'],'NOT IN')),200);
  assert.deepEqual(negated.items.map(row=>row.id),[next.id]);
  assert.equal(invocations.length,1);

  assert.deepEqual((await response<Page<Issue>>(await f.request(f.viewer,search(['Закрытый груз'])),200)).items,[]);
  await rejected(await f.request(f.viewer,search(['Зависший расчёт'])),422,'PLUGIN_QUERY_UNAVAILABLE');
  issueIds=[next.id];
  await deploy('1.0.1','1.0.0','/lookup/delivery');
  const redeployed=await response<Page<Issue>>(await f.request(f.viewer,search(['Великий Новгород'])),200);
  assert.deepEqual(redeployed.items.map(row=>row.id),[next.id]);
  assert.equal(invocations.at(-1)?.version,'1.0.1');
  assert.equal(invocations.at(-1)?.path,'/lookup/delivery');
});
