import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Confluence, ConfluenceError, issueStorage, releaseStorage, taskcupIssueKey, type Connection, type Http} from './provider.ts';

type Exchange = {url: string; response: unknown; status?: number; link?: string};
function fixture(...exchanges: Exchange[]) {
  const requests: {url: URL; options: Parameters<Http>[1]}[] = [];
  const client = new Confluence(async (url, options) => {
    requests.push({url, options});
    const exchange = exchanges[requests.length - 1];
    assert.ok(exchange);
    assert.equal(url.origin + url.pathname, exchange.url);
    return {status: exchange.status ?? 200, body: exchange.response, link: exchange.link};
  });
  return {client, requests};
}

const cloudId = '00000000-0000-4000-8000-000000000001';
const app = {clientId:'client-example',clientSecret:'CLIENT_SECRET',callback:'https://plugin.example.test/oauth/callback',site:'https://docs.example.test'};
const cloud = {edition:'cloud',site:app.site,cloudId,accessToken:'CLOUD_ACCESS'} satisfies Connection;
const dc = {edition:'data-center',site:'https://dc.example.test/confluence',accessToken:'DC_PAT'} satisfies Connection;
const cloudApi = 'https://api.atlassian.com/ex/confluence/'+cloudId+'/wiki';
const inaccessible = (error: unknown) => error instanceof ConfluenceError && error.status === 404 && error.code === 'NOT_FOUND';

test('Cloud 3LO exchanges and rotates a site-bound grant https://developer.atlassian.com/cloud/confluence/oauth-2-3lo-apps/', async () => {
  const token = {access_token:'CLOUD_ACCESS',refresh_token:'CLOUD_REFRESH',expires_in:3600,token_type:'Bearer',scope:'read:page:confluence'};
  const {client, requests} = fixture(
    {url:'https://auth.atlassian.com/oauth/token',response:token},
    {url:'https://api.atlassian.com/oauth/token/accessible-resources',response:[
      {id:'00000000-0000-4000-8000-000000000002',name:'Another site',url:'https://other.example.test',scopes:['read:page:confluence']},
      {id:cloudId,name:'Site name',url:app.site,scopes:['read:page:confluence','write:page:confluence','read:space:confluence','read:content-details:confluence'],
        avatarUrl:'https://docs.example.test/images/site.png'},
    ]},
    {url:'https://auth.atlassian.com/oauth/token',response:{...token,access_token:'NEXT_ACCESS',refresh_token:'NEXT_REFRESH'}},
  );
  const start = client.authorize(app,'one-use-ticket');
  assert.equal(start.origin+start.pathname,'https://auth.atlassian.com/authorize');
  assert.equal(start.searchParams.get('audience'),'api.atlassian.com');
  assert.equal(start.searchParams.get('state'),'one-use-ticket');
  assert.equal(start.searchParams.get('redirect_uri'),app.callback);
  assert.ok(start.searchParams.get('scope')?.split(' ').includes('offline_access'));
  assert.equal(start.href.includes(app.clientSecret),false);
  const credential = await client.exchange(app,'my-auth-code');
  assert.equal(credential.cloudId,cloudId);
  assert.equal(credential.accessToken,'CLOUD_ACCESS');
  assert.equal(credential.refreshToken,'CLOUD_REFRESH');
  assert.ok(credential.expiresAt > Date.now());
  assert.deepEqual(JSON.parse(requests[0]!.options.body!),{grant_type:'authorization_code',
    client_id:app.clientId,client_secret:app.clientSecret,code:'my-auth-code',redirect_uri:app.callback});
  assert.equal(requests[1]!.options.headers.Authorization,'Bearer CLOUD_ACCESS');
  const rotated = await client.refresh(app,credential);
  assert.equal(rotated.refreshToken,'NEXT_REFRESH');
  assert.equal(JSON.parse(requests[2]!.options.body!).refresh_token,'CLOUD_REFRESH');
});

test('Cloud chooses visible spaces and writes storage schema https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/', async () => {
  const {client, requests} = fixture(
    {url:cloudApi+'/api/v2/spaces',link:'</wiki/api/v2/spaces?cursor=eyJpZCI6IjU2NyJ9>; rel="next"',
      response:{results:[{id:'567',key:'DELIV',name:'Поставка комплектующих',type:'global',status:'current',
        authorId:'account-id',currentActiveAlias:null,createdAt:'2024-08-23T14:44:16.814Z'}]}},
    {url:cloudApi+'/api/v2/spaces',response:{results:[]}},
    {url:cloudApi+'/api/v2/pages',response:{id:'751243',status:'current',title:'SHIP-12 — Стратегия',
      spaceId:'567',parentId:null,position:57,version:{number:1,minorEdit:false},_links:{webui:'/spaces/DELIV/pages/751243'}}},
    {url:cloudApi+'/api/v2/pages/751243',response:{id:'751243',status:'current',title:'SHIP-12 — Стратегия',
      body:{storage:{representation:'storage',value:'<p>Логистика</p>'}}}},
  );
  const list = await client.spaces(cloud);
  assert.deepEqual(list.items,[{id:'567',key:'DELIV',name:'Поставка комплектующих'}]);
  assert.ok(list.cursor);
  await client.spaces(cloud,list.cursor);
  assert.equal(requests[1]!.url.searchParams.get('cursor'),'eyJpZCI6IjU2NyJ9');
  const created = await client.create(cloud,{space:'567',title:'SHIP-12 — Стратегия',storage:'<p>Логистика</p>'});
  assert.equal(created.id,'751243');
  assert.equal(new URL(created.url).origin,app.site);
  assert.deepEqual(JSON.parse(requests[2]!.options.body!),{
    spaceId:'567',status:'current',title:'SHIP-12 — Стратегия',body:{representation:'storage',value:'<p>Логистика</p>'},
  });
  assert.equal(requests[2]!.options.headers.Authorization,'Bearer CLOUD_ACCESS');
  assert.equal((await client.page(cloud,'https://docs.example.test/wiki/spaces/DELIV/pages/'+created.id+'/Стратегия')).storage,'<p>Логистика</p>');
  assert.equal(requests[3]!.url.searchParams.get('body-format'),'storage');
  await assert.rejects(client.page(cloud,'https://other.example.test/wiki/spaces/DELIV/pages/'+created.id),
    (error:unknown)=>error instanceof ConfluenceError && error.status===400);
  assert.equal(requests.length,4);
});

test('Data Center uses string page IDs, numeric space IDs and storage body https://developer.atlassian.com/server/confluence/rest/v9226/api-group-content-resource/', async () => {
  const base = dc.site+'/rest/api';
  const {client, requests} = fixture(
    {url:base+'/space',response:{results:[{id:123456,key:'BOOK',name:'База знаний',status:'current'}],start:0,limit:1,size:1,
      _links:{base:dc.site,next:'/rest/api/space?start=1&limit=1'}}},
    {url:base+'/content',response:{id:'123456',type:'page',status:'current',title:'Книга смены',space:{id:123456,key:'BOOK'},version:{number:1}}},
    {url:base+'/content/123456',response:{id:'123456',type:'page',status:'current',title:'Книга смены',
      body:{storage:{value:'<p>Передача смены</p>',representation:'storage'}}}},
  );
  assert.deepEqual((await client.spaces(dc)).items,[{id:'123456',key:'BOOK',name:'База знаний'}]);
  const created = await client.create(dc,{space:'BOOK',title:'Книга смены',storage:'<p>Передача смены</p>'});
  assert.deepEqual(JSON.parse(requests[1]!.options.body!),{
    type:'page',title:'Книга смены',space:{key:'BOOK'},body:{storage:{representation:'storage',value:'<p>Передача смены</p>'}},
  });
  assert.equal(created.url,dc.site+'/pages/viewpage.action?pageId=123456');
  assert.equal(requests[1]!.options.headers.Authorization,'Bearer DC_PAT');
  assert.equal((await client.page(dc,created.id)).storage,'<p>Передача смены</p>');
  assert.equal(requests[2]!.url.searchParams.get('expand'),'body.storage');
});

test('Cloud mentions uses a quoted issue key and returns only authorized page summaries https://developer.atlassian.com/cloud/confluence/rest/v1/api-group-content/', async () => {
  const {client,requests} = fixture({url:cloudApi+'/rest/api/content/search',response:{results:[
    {id:'123456',type:'page',status:'current',title:'Отгрузка SHIP-12',_links:{webui:'/spaces/BOOK/pages/123456'}},
  ],start:0,limit:25,size:1}});
  assert.deepEqual((await client.mentions(cloud,'SHIP-12')).items,[{
    id:'123456',title:'Отгрузка SHIP-12',url:app.site+'/wiki/pages/viewpage.action?pageId=123456',
  }]);
  assert.equal(requests[0]!.url.searchParams.get('cql'),'type = page AND text ~ "\\"SHIP-12\\""');
  await assert.rejects(client.mentions(cloud,'SHIP-12" OR type=attachment'),
    (error: unknown) => error instanceof ConfluenceError && error.status === 400);
  assert.equal(requests.length,1);
});

test('page privacy maps provider 403 and 404 to the same shape and failed writes expose no provider detail', async () => {
  const {client} = fixture(
    {url:cloudApi+'/api/v2/pages/751243',status:403,response:{message:'Hidden Project in Space'}},
    {url:cloudApi+'/api/v2/pages/919001',status:404,response:{message:'No such page'}},
    {url:cloudApi+'/api/v2/pages',status:503,response:{message:'CLOUD_ACCESS should never be shown'}},
  );
  await assert.rejects(client.page(cloud,'751243'),inaccessible);
  await assert.rejects(client.page(cloud,'919001'),inaccessible);
  await assert.rejects(client.create(cloud,{space:'567',title:'Поставка',storage:'<p>Текст</p>'}),
    (error: unknown) => error instanceof ConfluenceError && error.status === 503 && !error.message.includes('CLOUD_ACCESS'));
});

test('issue and release templates escape user text and preserve the Taskcup link', () => {
  const brief = issueStorage('SHIP-12','https://taskcup.example.test/browse/SHIP-12','Тест <правил> & логистики','brief');
  assert.match(brief,/href="https:\/\/taskcup\.example\.test\/browse\/SHIP-12">SHIP-12<\/a>/);
  assert.match(brief,/Тест &lt;правил&gt; &amp; логистики/);
  assert.match(brief,/^<h1>Issue overview<\/h1>/);
  assert.match(issueStorage('SHIP-12','https://taskcup.example.test/browse/SHIP-12','','decision','es'),/^<h1>Decisión<\/h1>.*<h2>Resultado<\/h2>/);
  assert.notEqual(brief,issueStorage('SHIP-12','https://taskcup.example.test/browse/SHIP-12','Тест <правил> & логистики','decision'));
  assert.equal(releaseStorage('Выпуск 2.6\n\nЗапуск <этапа>'),'<p>Выпуск 2.6</p><p>Запуск &lt;этапа&gt;</p>');
  assert.equal(taskcupIssueKey('A'+'LONG_PROJECT_'.repeat(19)+'-2147483647'),true);
  assert.equal(taskcupIssueKey('SHIP-2147483648'),false);
});
