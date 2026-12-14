import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,type IncomingMessage} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test,type TestContext} from 'node:test';
import {OutboundClient} from '../src/core/outbound';
import {asana,clickup,monday,trello,type RemoteAdapter} from '../src/modules/import/providers/remote-cloud';
import {bugzilla,fogbugz,mantis,pivotal,redmine,trac} from '../src/modules/import/providers/remote-trackers';
import {providerAttachment,ProviderHttp,type Browse,type ProviderAuth,type Source} from '../src/modules/import/providers/remote-http';
import type {ImportProvider} from '@taskcup/shared';

type Request = {path:string;query:URLSearchParams;body:Record<string,unknown>};
type ApiFixture = {
  docs:string; provider:ImportProvider; adapter:RemoteAdapter; auth:ProviderAuth;
  headers?:IncomingMessage['headers']; pathPrefix?:string;
  request:(request:Request)=>unknown; source:Source; parent?:Browse['parent']; issues:unknown[]|((origin:string)=>unknown[]);
};

const exampleToken = 'provider-example-token';
const auth = {token:exampleToken};
const date = '2012-12-12T12:00:00Z';
const mantisBacklog = Array.from({length:50},(_,index) => ({id:8000+index,summary:`Перепроверить место хранения №${index+1}`}));
const fixtures:ApiFixture[] = [
  {
    docs:'https://developer.atlassian.com/cloud/trello/rest/api-group-boards/#api-boards-id-cards-get',
    provider:'trello',adapter:trello,auth:{token:exampleToken,account:'publicKey'},
    headers:{authorization:'OAuth oauth_consumer_key="publicKey", oauth_token="provider-example-token"'},
    pathPrefix:'/1',source:{id:'000000000000000000000001',name:'Доставка',selectable:true},
    request({path,query}) {
      const board = '/boards/000000000000000000000001';
      if (path==='/members/me/boards') return [{id:'000000000000000000000001',name:'Доставка',closed:false}];
      if (path===board+'/lists') return [{id:'list1',name:'Входящие',closed:false}];
      if (path===board+'/members') return [{id:'member1',fullName:'Пример Участника',username:'fixture-member'}];
      if (path===board+'/cards') {
        assert.equal(query.get('attachments'),'true');
        return [{id:'card1',idList:'list1',name:'Принять ключи',desc:'У поста охраны',due:null,badges:{comments:1},
          idMembers:['member1'],labels:[{id:'red',name:'Срочно',color:'red'}],attachments:[{id:'file1',url:'https://example.test/акт'}]}];
      }
      if (path==='/cards/card1/actions') return [{id:'action1',date,type:'commentCard',memberCreator:{id:'member1',username:'fixture-member'},
        data:{card:{id:'card1'},text:'Ключи у смены'}}];
    },
    issues:[{sourceId:'card1',title:'Принять ключи',description:'У поста охраны',status:'Входящие',assignee:'fixture-member',labels:['Срочно'],
      comments:[{body:'Ключи у смены',author:'fixture-member',createdAt:date}],attachments:['https://example.test/%D0%B0%D0%BA%D1%82']}],
  },
  {
    docs:'https://developers.asana.com/reference/gettasksforproject',provider:'asana',adapter:asana,auth,
    headers:{authorization:'Bearer '+exampleToken},pathPrefix:'/api/1.0',parent:'workspace:12345',
    source:{id:'1200',name:'Курьеры',selectable:true},
    request({path,query}) {
      if (path==='/workspaces/12345/projects') return {data:[{gid:'1200',name:'Курьеры'}],next_page:null};
      if (path==='/projects/1200/tasks') return query.has('offset') ? {data:[],next_page:null} : {data:[{
        gid:'5678',name:'Уточнить адрес',notes:'Квартира не указана',due_on:'2026-12-01',due_at:null,completed:false,
        num_subtasks:1,parent:null,assignee:{gid:'4',email:'courier@example.test',name:'Полина'},created_by:null,
        memberships:[{project:{gid:'1201'},section:{name:'Соседний проект'}},{project:{gid:'1200'},section:{name:'Новые'}}],tags:[{gid:'5',name:'Проверка'}],
      }],next_page:{offset:'next>>',uri:'https://app.asana.com/api/1.0/project/1200/tasks?offset=next'}};
      if (path==='/tasks/5678/subtasks') return {data:[{gid:'5679',name:'Запросить телефон',parent:{gid:'5678'},num_subtasks:0,completed:true}],next_page:null};
      if (path==='/tasks/5678/stories') return {data:[{gid:'201',resource_subtype:'comment_added',text:'Звонок после шести',created_by:{name:'Влад'},created_at:date}],next_page:null};
      if (path==='/tasks/5679/stories') return {data:[],next_page:null};
      if (path==='/attachments') return {data:query.get('parent')==='5678' ? [{gid:'300',download_url:'https://example.test/address.pdf',permanent_url:null}] : [],next_page:null};
    },
    issues:[{sourceId:'5678',title:'Уточнить адрес',description:'Квартира не указана',assignee:'courier@example.test',dueDate:'2026-12-01',status:'Новые',labels:['Проверка'],
      comments:[{body:'Звонок после шести',author:'Влад',createdAt:date}],attachments:['https://example.test/address.pdf']},
    {sourceId:'5679',title:'Запросить телефон',parent:'5678',status:'Completed'}],
  },
  {
    docs:'https://developer.monday.com/api-reference/reference/items-page',provider:'monday',adapter:monday,auth,
    headers:{authorization:exampleToken},pathPrefix:'/v2',parent:'workspace:10',source:{id:'19',name:'Доска поставок',selectable:true},
    request({path,body}) {
      assert.equal(path,'/');
      const query = String(body.query);
      if (query.includes('ImportBoards')) return {data:{boards:[{id:'19',name:'Доска поставок'}]}};
      if (query.includes('ImportItems')) return {data:{boards:[{items_page:{cursor:'page-2',items:[{id:'210',name:'Заказать шкаф',
        creator:{id:'500',name:'Виктор',email:'viktor@example.test'},column_values:[{id:'status',type:'status',text:'В работе'},
          {id:'long_text',type:'long_text',text:'160 × 80 см'},{id:'person',type:'people',text:null,persons_and_teams:[{id:'501',kind:'person'}]}],
        assets:[{id:'801',name:'Эскиз',url:'https://example.test/cabinet.jpg',public_url:null}],subitems:[{id:'211',name:'Уточнить цвет',creator:null,column_values:[],assets:[]}],
      }]}}]}};
      if (query.includes('ImportMore')) return {data:{next_items_page:{cursor:null,items:[{id:'212',name:'Проверка фурнитуры',creator:null,column_values:[],assets:[],subitems:[]}]}}};
      if (query.includes('ImportPerson')) return {data:{users:[{id:'501',name:'Полина',email:'polina@example.test'}]}};
      if (query.includes('ImportUpdates')) return {data:{items:[{updates:(body.variables as {id:string[]}).id[0]==='210' ?
        [{id:'601',body:'<p>Уточнено</p>',text_body:'Уточнено',created_at:date,creator:null}] : []}]}};
    },
    issues:[{sourceId:'210',title:'Заказать шкаф',description:'160 × 80 см',reporter:'viktor@example.test',assignee:'polina@example.test',status:'В работе',
      comments:[{body:'Уточнено',createdAt:date}],attachments:['https://example.test/cabinet.jpg']},
    {sourceId:'211',title:'Уточнить цвет',parent:'210'},{sourceId:'212',title:'Проверка фурнитуры'}],
  },
  {
    docs:'https://developer.clickup.com/reference/gettasks',provider:'clickup',adapter:clickup,auth:{token:'pk_example'},
    headers:{authorization:'pk_example'},pathPrefix:'/api/v2',parent:'folder:5',source:{id:'6',name:'Разгрузка',selectable:true},
    request({path,query}) {
      if (path==='/folder/5/list') return {lists:[{id:'6',name:'Разгрузка',archived:false}]};
      if (path==='/list/6/task') {
        assert.equal(query.get('include_closed'),'true');
        assert.equal(query.get('page'),'0');
        return {last_page:true,tasks:[{id:'9hx',name:'Проверить высоту проезда',description:'С учётом шлагбаума',
          status:{status:'in progress',type:'custom'},priority:null,parent:null,due_date:'1796083200000',time_estimate:3600000,
          assignees:[{id:502,username:'polina',email:'polina@example.test'}],creator:null,tags:[{name:'склад'}]}]};
      }
      if (path==='/task/9hx') return {id:'9hx',attachments:[{id:'1',url:'https://example.test/parking.png'}]};
      if (path==='/task/9hx/comment') return {comments:[{id:'708',comment_text:'Въезд открыт',user:{id:1,username:'vlad'},date:'1355313600000'}]};
    },
    issues:[{sourceId:'9hx',title:'Проверить высоту проезда',description:'С учётом шлагбаума',status:'in progress',
      assignee:'polina@example.test',labels:['склад'],dueDate:'2026-12-01',originalEstimate:3600,
      comments:[{body:'Въезд открыт',author:'vlad',createdAt:'2012-12-12T12:00:00.000Z'}],attachments:['https://example.test/parking.png']}],
  },
  {
    docs:'https://bugzilla.readthedocs.io/en/latest/api/core/v1/bug.html',provider:'bugzilla',adapter:bugzilla,auth,
    headers:{'x-bugzilla-api-key':exampleToken},pathPrefix:'/rest',source:{id:'6',name:'Маршруты',selectable:true},
    request({path,query}) {
      if (path==='/product_accessible') return {ids:[6]};
      if (path==='/product') {
        assert.equal(query.get('ids'),'6');
        return {products:[{id:6,name:'Маршруты',is_active:true}]};
      }
      if (path==='/bug') return {bugs:[{id:52,summary:'Не грузится карта',status:'CONFIRMED',priority:'P1',creator:'reporter@example.test',
        assigned_to:'vlad@example.test',component:'Карта',version:'1.2',keywords:['address'],depends_on:[51],blocks:[],estimated_time:3,remaining_time:1.5}]};
      if (path==='/bug/52/comment') return {bugs:{52:{comments:[{id:2,text:'Правки при масштабировании',creator:'reporter@example.test',creation_time:date,is_private:false},
        {id:3,text:'Внутренний разговор',is_private:true}]}}};
      if (path==='/bug/52/attachment') return {bugs:{52:[]},attachments:{}};
    },
    issues:[{sourceId:'52',title:'Не грузится карта',description:'Правки при масштабировании',status:'CONFIRMED',priority:'P1',
      reporter:'reporter@example.test',assignee:'vlad@example.test',components:['Карта'],versions:['1.2'],labels:['address'],links:[{target:'51',type:'blockedBy'}],
      originalEstimate:10800,remainingEstimate:5400}],
  },
  {
    docs:'https://github.com/mantisbt/mantisbt/blob/release-2.26.4/api/rest/restcore/issues_rest.php',provider:'mantis',adapter:mantis,auth,
    headers:{authorization:exampleToken},pathPrefix:'/api/rest',source:{id:'6',name:'Посылки',selectable:true},
    request({path,query}) {
      if (path==='/projects/') return {projects:[{id:6,name:'Посылки',enabled:true}]};
      if (path==='/issues/') {
        assert.equal(query.get('project_id'),'6');
        assert.equal(query.get('page_size'),'50');
        if (query.get('page')==='1') return {issues:mantisBacklog};
        assert.equal(query.get('page'),'2');
        return {issues:[{id:52,summary:'Проверить коды',description:'Выборочная инвентаризация',reporter:{id:1,name:'admin'},handler:null,
          status:{id:10,name:'new',label:'new'},priority:{id:30,name:'normal'},category:{id:1,name:'Общие'},version:null,
          tags:[{id:5,name:'склад'}],notes:[{id:1,text:'Обсудили на смене',reporter:{id:1,name:'admin'},view_state:{id:10,name:'public'},created_at:date},
          {id:2,text:'Приватная заметка',view_state:{id:50,name:'private'}}],attachments:[]}]};
      }
    },
    issues:[...mantisBacklog.map(({id,summary}) => ({sourceId:String(id),title:summary})),
    {sourceId:'52',title:'Проверить коды',description:'Выборочная инвентаризация',reporter:'admin',status:'new',priority:'normal',
      components:['Общие'],labels:['склад'],comments:[{body:'Обсудили на смене',author:'admin',createdAt:date}]}],
  },
  {
    docs:'https://www.redmine.org/projects/redmine/wiki/Rest_Issues',provider:'redmine',adapter:redmine,auth,
    headers:{'x-redmine-api-key':exampleToken},source:{id:'6',name:'История',selectable:true},
    request({path,query}) {
      if (path==='/projects.json') return {projects:[{id:6,name:'История',identifier:'story'}],total_count:1,offset:0,limit:50};
      if (path==='/issues.json') {
        assert.equal(query.get('status_id'),'*');
        return {issues:[{id:52,subject:'Удалить старую ссылку',description:null,tracker:{id:1,name:'Bug'},status:{id:2,name:'Closed'},
          priority:{id:3,name:'High'},author:{id:7,name:'Ольга'},parent:{id:51},due_date:'2026-12-01',estimated_hours:1.5,
          category:{id:9,name:'Веб'},fixed_version:{id:10,name:'1.1'}}],total_count:1,offset:0,limit:50};
      }
      if (path==='/issues/52.json') return {issue:{id:52,spent_hours:0.5,
        journals:[{id:124,notes:'Ссылка удалена',user:{id:7,name:'Ольга'},created_on:date,private_notes:false}],
        relations:[{id:10,issue_id:51,issue_to_id:52,relation_type:'blocks',delay:null}],
        attachments:[{id:80,filename:'log.txt',content_url:'https://example.test/log.txt'}]}};
      if (path==='/time_entries.json') {
        assert.equal(query.get('issue_id'),'52');
        return {time_entries:[{id:9,issue:{id:52},user:{id:7,name:'Ольга'},hours:0.5,comments:'Проверка правки',spent_on:'2026-11-30'}],total_count:1};
      }
    },
    issues:[{sourceId:'52',title:'Удалить старую ссылку',type:'Bug',status:'Closed',priority:'High',reporter:'Ольга',parent:'51',
      dueDate:'2026-12-01',originalEstimate:5400,components:['Веб'],versions:['1.1'],links:[{target:'51',type:'blockedBy'}],
      comments:[{body:'Ссылка удалена',author:'Ольга',createdAt:date}],attachments:['https://example.test/log.txt'],
      worklogs:[{seconds:1800,startedAt:'2026-11-30T00:00:00Z',author:'Ольга',comment:'Проверка правки'}]}],
  },
  {
    docs:'https://trac-hacks.org/wiki/XmlRpcPlugin',provider:'trac',adapter:trac,auth:{token:exampleToken,account:'trac'},
    headers:{authorization:'Basic '+Buffer.from('trac:'+exampleToken).toString('base64')},source:{id:'trac-instance',name:'Trac',selectable:true},
    request({path,body}) {
      assert.equal(path,'/login/rpc');
      const at = {__jsonclass__:['datetime','2012-12-12T12:00:00']};
      const data:Record<string,unknown> = {
        'system.listMethods':['ticket.query','ticket.get','ticket.changeLog'],
        'ticket.query':[52],
        'ticket.get':[52,at,at,{summary:'Обновить обработчик',description:'Сначала на тестовой копии',type:'defect',status:'new',
          priority:'major',owner:'fixture-member',reporter:'vlad',component:'core',version:'1.0',keywords:'данные,апгрейд'}],
        'ticket.changeLog':[[at,'fixture-member','status','new','assigned',1],[at,'fixture-member','comment','1','Принято',1]],
      };
      return {id:body.id,result:data[String(body.method)],error:null};
    },
    issues:[{sourceId:'52',title:'Обновить обработчик',description:'Сначала на тестовой копии',type:'defect',status:'new',priority:'major',
      assignee:'fixture-member',reporter:'vlad',components:['core'],versions:['1.0'],labels:['данные','апгрейд'],
      comments:[{body:'Принято',author:'fixture-member',createdAt:date}]}],
  },
  {
    docs:'https://litetracker.com/help/api.html (Pivotal Tracker API v5)',provider:'pivotal',adapter:pivotal,auth,
    headers:{'x-trackertoken':exampleToken},pathPrefix:'/services/v5',source:{id:'6',name:'Отгрузка',selectable:true},
    request({path,query}) {
      if (path==='/projects') return [{id:6,name:'Отгрузка',public:false}];
      if (path==='/projects/6/memberships') return [{id:13,role:'member',person:{id:7,name:'Олег',username:'oleg'}}];
      if (path==='/projects/6/stories') {
        assert.equal(query.get('offset'),'0');
        return [{id:52,name:'Запросить накладную',description:'От пункта выдачи',story_type:'feature',current_state:'started',
          owner_ids:[7],requested_by_id:7,deadline:null,estimate:2,labels:[{id:15,name:'накладная'}]}];
      }
      if (path==='/projects/6/stories/52/comments') {
        assert.equal(query.get('fields'),':default,file_attachments');
        return [{id:15,text:'Получили копию',person_id:7,created_at:date,file_attachments:[{
          id:24,kind:'file_attachment',filename:'накладная.pdf',uploaded:true,size:10294,download_url:'/file_attachments/24/download',
        }]}];
      }
    },
    issues:origin => [{sourceId:'52',title:'Запросить накладную',description:'От пункта выдачи',type:'feature',status:'started',assignee:'oleg',
      reporter:'oleg',labels:['накладная'],storyPoints:2,comments:[{body:'Получили копию',author:'oleg',createdAt:date}],
      attachments:[{uri:origin+'/file_attachments/24/download',name:'накладная.pdf'}]}],
  },
  {
    docs:'https://support.fogbugz.com/article/55700-using-json-with-the-fogbugz-api',provider:'fogbugz',adapter:fogbugz,auth,
    source:{id:'6',name:'Накладные',selectable:true},
    request({path,body}) {
      assert.equal(path,'/f/api/0/jsonapi');
      assert.equal(body.token,exampleToken);
      if (body.cmd==='listProjects') return {data:{projects:[{ixProject:6,sProject:'Накладные',fInbox:false}]},errors:[],errorCode:null};
      if (body.cmd==='search') {
        assert.match(String(body.q),/^project:"Накладные" opened:/);
        return {data:{count:1,totalHits:1,cases:[{ixBug:52,ixProject:6,sTitle:'Исправить номер',sStatus:'Active',sPersonAssignedTo:'Юлия',
          sPersonOpenedBy:'Андрей',ixBugParent:0,dtDue:null,tags:['Номер'],sArea:'Ввод',hrsOrigEst:4,hrsCurrEst:2,
          events:[{s:'Указан верный номер',sPerson:'Ольга',dt:date,attachments:[]}]}]},errors:[],errorCode:null};
      }
    },
    issues:[{sourceId:'52',title:'Исправить номер',status:'Active',assignee:'Юлия',reporter:'Андрей',labels:['Номер'],components:['Ввод'],
      originalEstimate:14400,remainingEstimate:7200,comments:[{body:'Указан верный номер',author:'Ольга',createdAt:date}]}],
  },
];

async function fixtureServer(t:TestContext,fixture:ApiFixture) {
  const previous = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = previous;
  });
  const errors:unknown[] = [];
  const server = createServer((req,res) => {
    void (async () => {
      const chunks:Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Request['body'] : {};
      for (const [name,value] of Object.entries(fixture.headers ?? {})) assert.equal(req.headers[name],value);
      const address = new URL(req.url!,'http://127.0.0.1');
      const prefix = fixture.pathPrefix ?? '';
      assert.ok(address.pathname.startsWith(prefix));
      const output = fixture.request({path:address.pathname.slice(prefix.length) || '/',query:address.searchParams,body});
      if (output === undefined) throw Error('Unexpected provider route '+address.pathname);
      res.setHeader('content-type','application/json');
      res.end(JSON.stringify(output));
    })().catch(error => {
      errors.push(error);
      res.statusCode = 400;
      res.end('{}');
    });
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    await new Promise<void>((resolve,reject)=>server.close(error => error ? reject(error) : resolve()));
    assert.deepEqual(errors,[]);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {http:new ProviderHttp(new OutboundClient(),fixture.provider,origin+(fixture.pathPrefix ?? ''),fixture.auth),origin};
}

for (const fixture of fixtures) {
  test(`${fixture.provider} source listing and normalized issues match the API response types (${fixture.docs})`,async t => {
    const {http,origin} = await fixtureServer(t,fixture);
    const sources = await fixture.adapter.sources(http,{limit:50,parent:fixture.parent});
    assert.deepEqual(sources.items,[fixture.source]);
    const issues:unknown[] = [];
    for await (const issue of fixture.adapter.issues(http,fixture.source.id)) issues.push(issue);
    assert.deepEqual(issues,typeof fixture.issues==='function' ? fixture.issues(origin) : fixture.issues);
  });
}

test('Only documented same-origin Trello and Redmine attachment paths can use provider credentials', () => {
  const base = 'https://taskcup.example.test/redmine';
  assert.equal(providerAttachment('redmine',base,base+'/attachments/download/25/акт.pdf'),true);
  assert.equal(providerAttachment('redmine',base,base+'-elsewhere/attachments/download/25/a.txt'),false);
  assert.equal(providerAttachment('redmine',base,base+'/attachments/download/25/a%2F..%2Fa.txt'),false);
  assert.equal(providerAttachment('redmine',base,'https://another.example.test/redmine/attachments/download/25/a.txt'),false);
  assert.equal(providerAttachment('trello','https://api.trello.com/1','https://api.trello.com/1/cards/card/attachments/file/download/a.txt'),true);
  assert.equal(providerAttachment('trello','https://api.trello.com/1','https://other.example.test/1/cards/card/attachments/file/download/a.txt'),false);
  assert.equal(providerAttachment('github','https://api.github.com','https://api.github.com/attachments/download/25/a.txt'),false);
});
