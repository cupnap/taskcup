import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {getIntrospectionQuery} from 'graphql';
import {issueFixture, rejected, response} from './issues-fixture';
import {graphSqlCounter} from './graph-sql-counter';

test('GraphQL Gateway selects fields, follows fragments and directives, and pages TQL with read-scoped tokens', async t=>{
  const f=await issueFixture(t);
  const first=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Отгрузка в Велинград'}),201);
  const second=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Приёмка на центральном складе'}),201);
  const {secret}=await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{name:'Отчёт по складам',scopes:['read']}),201);
  const query=`
    query Report($key: String!, $after: String, $details: Boolean!) {
      selected: issue(key: $key) { ...IssueFields project @include(if: $details) { key } }
      issues(q: "project = SHIP ORDER BY key ASC", first: 1, after: $after) { nodes { ...IssueFields } pageInfo { endCursor hasNextPage } }
    }
    fragment IssueFields on Issue { id key title }
  `;
  const run=(after?:string,details=true)=>fetch(f.base+'/graphql',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({query,operationName:'Report',variables:{key:first.key,details,after}}),
  });
  type Result={data:{selected:Issue;issues:{nodes:Issue[];pageInfo:{endCursor:string;hasNextPage:boolean}}}};
  const one=await response<Result>(await run(),200);
  assert.deepEqual(one.data.selected,{id:first.id,key:first.key,title:first.title,project:{key:'SHIP'}});
  assert.deepEqual(one.data.issues.nodes,[{id:first.id,key:first.key,title:first.title}]);
  assert.equal(one.data.issues.pageInfo.hasNextPage,true);
  const two=await response<Result>(await run(one.data.issues.pageInfo.endCursor,false),200);
  assert.deepEqual(two.data.selected,{id:first.id,key:first.key,title:first.title});
  assert.deepEqual(two.data.issues.nodes,[{id:second.id,key:second.key,title:second.title}]);
  assert.equal(two.data.issues.pageInfo.hasNextPage,false);
  const monitoringFetch=async()=>{
    await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
    const account=await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Сборщик метрик склада'}),201);
    const {secret:readMetrics}=await response<{secret:string}>(await f.request(f.admin,
      '/service-accounts/'+account.id+'/tokens','POST',{name:'Только мониторинг',scopes:['monitoring']}),201);
    return fetch(f.base+'/graphql',{method:'POST',headers:{authorization:'Bearer '+readMetrics,'content-type':'application/json'},body:JSON.stringify({query:'{ __typename }'})});
  };
  await rejected(await monitoringFetch(),403,'FORBIDDEN');
  const discovery=await response<{data:{__schema:{queryType:{name:string};mutationType:null;types:{name:string}[]}}}>(
    await f.request(f.viewer,'/graphql','POST',{query:getIntrospectionQuery()}),200,
  );
  assert.equal(discovery.data.__schema.queryType.name,'Query');
  assert.equal(discovery.data.__schema.mutationType,null);
  assert.ok(discovery.data.__schema.types.some(type=>type.name==='WorkGraph'));
});

test('Work relationships graph omits a hidden endpoint and sees grants and deletions on the next request',async t=>{
  const f=await issueFixture(t);
  const restricted=await f.project('VAULT',f.admin);
  const source=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверка поставщиков'}),201);
  const target=await response<Issue>(await f.request(f.admin,'/projects/'+restricted.id+'/issues','POST',{title:'Кассовые данные поставщика'}),201);
  await response(await f.request(f.admin,'/issues/'+source.key+'/links','POST',{type:'blocks',targetKey:target.key}),201);
  const id='ari:taskcup:issue/'+source.id;
  const targetId='ari:taskcup:issue/'+target.id;
  const query=`query Impact($id: ID!, $target: ID!, $missing: ID!) {
    workGraph {
      node(id: $id) { id kind title }
      hidden: node(id: $target) { id title }
      missing: node(id: $missing) { id title }
      relationships(id: $id, kind: LINK, first: 1) {
        nodes { kind label target { id kind title } }
        pageInfo { hasNextPage }
      }
    }
  }`;
  type Obj={id:string;kind:string;title:string};
  type Result={data:{workGraph:{node:Obj;hidden:Obj|null;missing:Obj|null;relationships:{nodes:{kind:string;label:string;target:Obj}[]}}}};
  const read=async()=> (await response<Result>(await f.request(f.viewer,'/work-graph/graphql','POST',{
    query,variables:{id,target:targetId,missing:'ari:taskcup:issue/'+randomUUID()},
  }),200)).data.workGraph;
  const hidden=await read();
  assert.deepEqual(hidden.node,{id,kind:'ISSUE',title:source.title});
  assert.equal(hidden.hidden,null);
  assert.equal(hidden.hidden,hidden.missing);
  assert.deepEqual(hidden.relationships.nodes,[]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[restricted.id,f.viewer.id]);
  const visible=await read();
  assert.deepEqual(visible.relationships.nodes,[{
    kind:'LINK',label:'blocks',target:{id:targetId,kind:'ISSUE',title:target.title},
  }]);
  await response(await f.request(f.admin,'/issues/'+target.key,'DELETE'),204);
  const deleted=await read();
  assert.equal(deleted.hidden,deleted.missing);
  assert.deepEqual(deleted.relationships.nodes,[]);
});

test('GraphQL rejects malformed input, mutations, recursive fragments and unbounded fan-out with 4xx', async t=>{
  const f=await issueFixture(t);
  for (const query of [
    '{',
    'mutation { issue(key:"SHIP-1") { id } }',
    '{ issue(key:"not a key") { id } }',
    '{ workGraph { node(id:"garbage") { id } } }',
    '{ issues(first: -1) { nodes { id } } }',
    '{ issues(first: 50) { nodes { links(first:50) { nodes { issue { id } } } } } }',
    '{ __schema { types { fields { type { fields { type { fields { name } } } } } } } }',
    '{ ...Many } fragment Many on Query { ...Many }',
  ]) await rejected(await f.request(f.member,'/graphql','POST',{query}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,'/graphql','POST',{query:'{ __typename }',variables:[{}]}),400,'INVALID_INPUT');
  await rejected(await fetch(f.base+'/graphql/schema'),401,'UNAUTHENTICATED');
});

test('Work relationships graph resolves comment and Git nodes only through a visible issue and a visible repository mapping',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Обновить шлюз маркировки'}),201);
  const comment=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{
    body:'Проверили обмен данными с упаковочной линией.',
  }),201);
  const {rows:[commit]}=await f.db.pool.query<{id:string}>(`WITH connection AS (
    INSERT INTO vcs_connections(name,provider,base_url) VALUES('GitLab склада','gitlab','https://gitlab.example.test') RETURNING id
  ), repository AS (
    INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
    SELECT id,'122','Маркировка','delivery/labels','https://gitlab.example.test/delivery/labels' FROM connection RETURNING id
  ), commit AS (
    INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at)
    SELECT id,'commit','2739ba5b8bc254f9','Синхронизировать коды маркировки',
      'https://gitlab.example.test/delivery/labels/-/commit/2739ba5b8bc254f9',now() FROM repository RETURNING id
  ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
    SELECT $1,id,'commit',$2 FROM commit RETURNING item_id AS id`,[issue.id,f.main.id]);
  const variables={issue:'ari:taskcup:issue/'+issue.id,comment:'ari:taskcup:comment/'+issue.id+'/'+comment.id,
    commit:'ari:taskcup:commit/'+issue.id+'/'+commit!.id};
  const query=`
    query Development($issue: ID!, $comment: ID!, $commit: ID!) {
      workGraph {
        discussion: node(id: $comment) { comment { body } }
        change: node(id: $commit) { development { kind title repository { provider name } } }
        changes: relationships(id: $issue, kind: COMMIT) { nodes { target { id } } }
      }
    }
  `;
  type Result={data:{workGraph:{discussion:unknown;change:unknown;changes:{nodes:unknown[]}}}};
  const read=async()=>(await response<Result>(await f.request(f.viewer,'/work-graph/graphql','POST',{query,variables}),200)).data.workGraph;
  const allowed=await read();
  assert.deepEqual(allowed.discussion,{comment:{body:'Проверили обмен данными с упаковочной линией.'}});
  assert.deepEqual(allowed.change,{development:{kind:'COMMIT',title:'Синхронизировать коды маркировки',
    repository:{provider:'gitlab',name:'Маркировка'}}});
  assert.deepEqual(allowed.changes.nodes,[{target:{id:variables.commit}}]);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='vcs.view'");
  const denied=await read();
  assert.deepEqual(denied.discussion,allowed.discussion);
  assert.equal(denied.change,null);
  assert.deepEqual(denied.changes.nodes,[]);
});

test('GraphQL comment pages and direct comment nodes enforce the same audience',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Расписание закрытия ворот'}),201);
  const thread='/issues/'+issue.key+'/comments';
  const publicBody='Поставка принята на склад.';
  const privateBody='Сумма договора доступна только участникам.';
  const {id:publicId}=await response<{id:string}>(await f.request(f.member,thread,'POST',{body:publicBody}),201);
  const {id:privateId}=await response<{id:string}>(await f.request(f.member,thread,'POST',{
    body:privateBody,visibility:{type:'internal'},
  }),201);
  const run=async(actor:typeof f.member)=> (await response<{data:{
    issue:{comments:{nodes:{body:string}[]}};workGraph:{hidden:{comment:{body:string}}|null;missing:null;shared:{comment:{body:string}}};
  }}>(await f.request(actor,'/graphql','POST',{query:`
    query Discussion($key:String!,$hidden:ID!,$missing:ID!,$shared:ID!) {
      issue(key:$key) { comments(first:5) { nodes { body } } }
      workGraph {
        hidden:node(id:$hidden) { comment { body } }
        missing:node(id:$missing) { comment { body } }
        shared:node(id:$shared) { comment { body } }
      }
    }`,variables:{key:issue.key,hidden:'ari:taskcup:comment/'+issue.id+'/'+privateId,
      missing:'ari:taskcup:comment/'+issue.id+'/'+randomUUID(),shared:'ari:taskcup:comment/'+issue.id+'/'+publicId},
  }),200)).data;
  const viewer=await run(f.viewer);
  assert.deepEqual(viewer.issue.comments.nodes,[{body:publicBody}]);
  assert.equal(viewer.workGraph.hidden,viewer.workGraph.missing);
  assert.equal(viewer.workGraph.shared.comment.body,publicBody);
  const member=await run(f.member);
  assert.deepEqual(member.issue.comments.nodes.map(node=>node.body).sort(),[privateBody,publicBody].sort());
  assert.equal(member.workGraph.hidden?.comment.body,privateBody);
});

test('GraphQL and Jira count and page only comments in the current actor audience',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Расписание закрытия ворот'}),201);
  const thread='/issues/'+issue.key+'/comments';
  const publicBody='Поставка принята на склад.';
  const privateBody='Сумма договора доступна только участникам.';
  const {id:publicId}=await response<{id:string}>(await f.request(f.member,thread,'POST',{body:publicBody}),201);
  const {id:privateId}=await response<{id:string}>(await f.request(f.member,thread,'POST',{
    body:privateBody,visibility:{type:'internal'},
  }),201);
  const {rows:[group]}=await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Группа сверки договора') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.member.id]);
  const roleBody='Сверку проводит ответственная смена.';
  const groupBody='Спецификация только для группы приёмки.';
  const {id:roleId}=await response<{id:string}>(await f.request(f.member,thread,'POST',{
    body:roleBody,visibility:{type:'role',id:'member'},
  }),201);
  const {id:groupId}=await response<{id:string}>(await f.request(f.member,thread,'POST',{
    body:groupBody,visibility:{type:'group',id:group!.id},
  }),201);
  const run=async(actor:typeof f.member)=> (await response<{data:{
    issue:{comments:{nodes:{body:string}[]}};workGraph:{hidden:{comment:{body:string}}|null;role:unknown;group:unknown;missing:null;shared:{comment:{body:string}}};
  }}>(await f.request(actor,'/graphql','POST',{query:`
    query Discussion($key:String!,$hidden:ID!,$role:ID!,$group:ID!,$missing:ID!,$shared:ID!) {
      issue(key:$key) { comments(first:5) { nodes { body } } }
      workGraph {
        hidden:node(id:$hidden) { comment { body } }
        role:node(id:$role) { comment { body } }
        group:node(id:$group) { comment { body } }
        missing:node(id:$missing) { comment { body } }
        shared:node(id:$shared) { comment { body } }
      }
    }`,variables:{key:issue.key,hidden:'ari:taskcup:comment/'+issue.id+'/'+privateId,
      role:'ari:taskcup:comment/'+issue.id+'/'+roleId,group:'ari:taskcup:comment/'+issue.id+'/'+groupId,
      missing:'ari:taskcup:comment/'+issue.id+'/'+randomUUID(),shared:'ari:taskcup:comment/'+issue.id+'/'+publicId},
  }),200)).data;
  const viewer=await run(f.viewer);
  assert.deepEqual(viewer.issue.comments.nodes,[{body:publicBody}]);
  for (const comment of [viewer.workGraph.hidden,viewer.workGraph.role,viewer.workGraph.group])
    assert.equal(comment,viewer.workGraph.missing);
  assert.equal(viewer.workGraph.shared.comment.body,publicBody);
  const member=await run(f.member);
  assert.deepEqual(member.issue.comments.nodes.map(node=>node.body).sort(),[privateBody,publicBody,roleBody,groupBody].sort());
  assert.equal(member.workGraph.hidden?.comment.body,privateBody);
  assert.deepEqual(member.workGraph.role,{comment:{body:roleBody}});
  assert.deepEqual(member.workGraph.group,{comment:{body:groupBody}});
  const root=new URL(f.base).origin;
  const {secret}=await response<{secret:string}>(await f.request(f.viewer,'/profile/tokens','POST',{
    name:'Проверка каталога комментариев',scopes:['read'],
  }),201);
  for (const version of [2,3]) {
    const url=root+'/rest/api/'+version+'/issue/'+issue.key+'/comment';
    const headers={authorization:'Bearer '+secret};
    const first=await response<{total:number;comments:{id:string}[];nextPageToken?:string}>(
      await fetch(url+'?maxResults=1',{headers}),200);
    assert.equal(first.total,1);
    assert.equal(first.comments.length,1);
    assert.equal(first.nextPageToken,undefined);
    if (version===2) {
      const after=await response<{total:number;comments:unknown[]}>(
        await fetch(url+'?startAt=1&maxResults=1',{headers}),200);
      assert.deepEqual({total:after.total,comments:after.comments},{total:1,comments:[]});
    }
  }
});

test('Work relationships graph traverses a team assignment in both directions without including an inaccessible issue',async t=>{
  const f=await issueFixture(t);
  const team=await response<{id:string}>(await f.request(f.member,'/teams','POST',{
    name:'Экспедиторы Южного склада',description:'Сверка товара для региональных рейсов',
  }),201);
  const visible=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Выдать реестр накладных',extensions:{team:team.id}}),201);
  const restricted=await f.project('LOCKED',f.admin);
  const secret=await response<Issue>(await f.request(f.admin,'/projects/'+restricted.id+'/issues','POST',{
    title:'Закрытая выдача груза',extensions:{team:team.id},
  }),201);
  const workGraph=`query Assignment($id: ID!, $issue: ID!) {
    workGraph {
      team: node(id: $id) { id kind title }
      assigned: relationships(id:$id,kind:ISSUE) { nodes { target { id title } } }
      owner: relationships(id:$issue,kind:TEAM) { nodes { target { id title } } }
    }
  }`;
  const id='ari:taskcup:team/'+team.id;
  const issue='ari:taskcup:issue/'+visible.id;
  const variables={id,issue};
  type Result={data:{workGraph:{team:{id:string};assigned:{nodes:unknown[]};owner:{nodes:unknown[]}}}};
  const read=async()=>(await response<Result>(await f.request(f.viewer,'/work-graph/graphql','POST',{query:workGraph,variables}),200)).data.workGraph;
  const result=await read();
  assert.deepEqual(result.team,{id,kind:'TEAM',title:'Экспедиторы Южного склада'});
  assert.deepEqual(result.assigned.nodes,[{target:{id:issue,title:visible.title}}]);
  assert.deepEqual(result.owner.nodes,[{target:{id,title:'Экспедиторы Южного склада'}}]);
  assert.ok(!JSON.stringify(result).includes(secret.title));
  await response(await f.request(f.member,'/teams/'+team.id,'DELETE'),204);
  assert.deepEqual(await read(),{team:null,assigned:null,owner:{nodes:[]}});
});

test('GraphQL batches fields for fifty issues and root aliases within twenty SQL statements', async t=>{
  const {count,makeApp,restore}=graphSqlCounter();
  t.after(restore);
  const f=await issueFixture(t,makeApp);
  const parent=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'План отгрузок'}),201);
  const teams=await Promise.all(['Экспедиторы', 'Закупки', 'Маркировка', 'Диспетчеры'].map(async name=>
    response<{id:string}>(await f.request(f.member,'/teams','POST',{name}),201),
  ));
  const issues:Issue[]=[];
  for(let i=0;i<50;i++){
    const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{
      title:'Поставка № '+i,description:'Описание поставки № '+i,extensions:{team:teams[i%teams.length]!.id},
    }),201);
    issues.push(issue);
  }
  const ids=issues.map(issue=>issue.id);
  const assigned = new Map(issues.map((issue,i)=>[issue.key,teams[i%teams.length]!.id]));
  await f.db.pool.query('UPDATE issues SET parent_id=$1 WHERE id=ANY($2::uuid[])',[parent.id,ids]);
  await f.db.pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
    SELECT id,$1,'blocks' FROM unnest($2::uuid[]) id`,[parent.id,ids]);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body)
    SELECT id,$1,'Накладная принята' FROM unnest($2::uuid[]) id`,[f.member.id,ids]);
  const source='issues(q:"project = SHIP AND key != '+parent.key+' ORDER BY key",first:50)';
  type Node={key:string;description?:string;status?:{name:string};project?:{key:string};parent?:{key:string};
    team?:{id:string};links?:{nodes:{issue:{key:string}}[]};comments?:{nodes:{body:string}[]}};
  const fieldCases=[
    {fields:'description status { name } project { key }',check:(node:Node)=>{
      assert.ok(node.description?.startsWith('Описание поставки'));
      assert.ok(node.status?.name);
      assert.equal(node.project?.key,'SHIP');
    }},
    {fields:'parent { key } team { id }',check:(node:Node)=>{
      assert.equal(node.parent?.key,parent.key);
      assert.equal(node.team?.id,assigned.get(node.key));
    }},
    {fields:'links(first:1) { nodes { issue { key } } }',check:(node:Node)=>{
      assert.deepEqual(node.links?.nodes,[{issue:{key:parent.key}}]);
    }},
    {fields:'comments(first:1) { nodes { body } }',check:(node:Node)=>{
      assert.deepEqual(node.comments?.nodes,[{body:'Накладная принята'}]);
    }},
  ];
  const exceeded:string[]=[];
  const read=async (query:string)=>{
    const start=count();
    const result=await response<{data:Record<string,{nodes:Node[]}|Node>}>(await f.request(f.viewer,'/graphql','POST',{query}),200);
    const statements=count()-start;
    t.diagnostic('GraphQL SQL '+statements+' '+query.slice(0,150));
    if(statements>20) exceeded.push(query.slice(0,150)+' used '+statements+' SQL statements');
    return result.data;
  };
  for(const {fields,check} of fieldCases){
    const data=await read('{ '+source+' { nodes { key '+fields+' } } }');
    const nodes=(data.issues as {nodes:Node[]}).nodes;
    assert.equal(nodes.length,50);
    for(const node of nodes) check(node);
  }
  const aliases=issues.slice(0,40).map(({key},i)=>'a'+i+': issue(key:"'+key+'") { key description }');
  assert.equal(Object.keys(await read('{ '+aliases.join(' ')+' }')).length,40);
  const combined=await read('{ '+source+' { nodes { key '+fieldCases.map(({fields})=>fields).join(' ')+' } } }');
  const nodes=(combined.issues as {nodes:Node[]}).nodes;
  assert.equal(nodes.length,50);
  for(const node of nodes) for(const {check} of fieldCases) check(node);
  assert.deepEqual(exceeded,[]);
});

test('GraphQL comments(first:1) on fifty issues stays within twenty SQL statements',async t=>{
  const {count,since,makeApp,restore}=graphSqlCounter();
  t.after(restore);
  const f=await issueFixture(t,makeApp);
  const issueIds:string[]=[];
  for(let i=0;i<50;i++){
    const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Складская поставка № '+i}),201);
    issueIds.push(issue.id);
  }
  type CommentPage={nodes:{id:string}[];pageInfo?:{endCursor:string;hasNextPage:boolean}};
  type Result={data:{issues:{nodes:{comments:CommentPage;recent?:CommentPage}[]}}};
  async function read(label:string,fields='comments(first:1) { nodes { id } }'){
    const query='{ issues(q:"project = SHIP",first:50) { nodes { '+fields+' } } }';
    const start=count();
    const result=await response<Result>(await f.request(f.viewer,'/graphql','POST',{query}),200);
    const statements=since(start);
    t.diagnostic('GraphQL comments '+label+': '+statements.length+' SQL statements');
    assert.ok(statements.length<=20, 'comments '+label+' used '+statements.length+' SQL statements');
    assert.equal(statements.filter(sql=>typeof sql==='string' && /FROM issue_comments c/.test(sql)).length,1);
    assert.equal(result.data.issues.nodes.length,50);
    return result.data.issues.nodes;
  }
  assert.ok((await read('empty pages')).every(node=>!node.comments.nodes.length));
  const {rows}=await f.db.pool.query<{id:string}>(`
    INSERT INTO issue_comments(issue_id,author_id,body,created_at)
    SELECT id,$1,'Накладная № ' || i,now()+i*interval '1 second'
    FROM unnest($2::uuid[]) id CROSS JOIN generate_series(1,2) i
    RETURNING id`,[f.member.id,issueIds]);
  const known=new Set(rows.map(({id})=>id));
  const populated=await read('populated pages with cursors');
  assert.ok(populated.every(node=>node.comments.nodes.length===1 && known.has(node.comments.nodes[0]!.id)));
  const aliased=await read('aliases with different page sizes',`
    comments(first:1) { nodes { id } pageInfo { endCursor hasNextPage } }
    recent:comments(first:2) { nodes { id } pageInfo { hasNextPage } }`);
  assert.ok(aliased.every(({comments,recent})=>comments.pageInfo?.hasNextPage && comments.pageInfo.endCursor &&
    recent?.nodes.length===2 && recent.nodes[0]!.id===comments.nodes[0]!.id && !recent.pageInfo?.hasNextPage));
});

test('batched GraphQL comment cursors keep each issue page independent and preserve tied timestamps',async t=>{
  const f=await issueFixture(t);
  const makeIssue=async (title:string)=>response<Issue>(await f.request(f.member,f.list,'POST',{title}),201);
  const issues=await Promise.all([makeIssue('Таможенная декларация'),makeIssue('Проверка пломбы')]);
  await f.db.pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at)
    SELECT issue,$1,body,'2026-07-01T12:00:00.987654Z' FROM unnest($2::uuid[]) issue
    CROSS JOIN unnest(ARRAY['Принято','Проверено']) body`,[f.member.id,issues.map(issue=>issue.id)]);
  const query=`query Discussion($a:String!,$b:String!,$first:String,$second:String){
    a: issue(key:$a) { comments(first:1,after:$first) { nodes { id body } pageInfo { endCursor hasNextPage } } }
    b: issue(key:$b) { comments(first:1,after:$second) { nodes { id body } pageInfo { endCursor hasNextPage } } }
  }`;
  const read=(first?:string,second?:string)=>f.request(f.viewer,'/graphql','POST',{
    query,variables:{a:issues[0]!.key,b:issues[1]!.key,first,second},
  });
  type Slice={comments:{nodes:{id:string;body:string}[];pageInfo:{endCursor:string;hasNextPage:boolean}}};
  type Discussion={data:{a:Slice;b:Slice}};
  const page1=(await response<Discussion>(await read(),200)).data;
  assert.ok(page1.a.comments.pageInfo.hasNextPage);
  assert.ok(page1.b.comments.pageInfo.hasNextPage);
  const first=page1.a.comments.pageInfo.endCursor;
  const second=page1.b.comments.pageInfo.endCursor;
  const page2=(await response<Discussion>(await read(first,second),200)).data;
  for(const key of ['a','b'] as const) {
    assert.equal(page2[key].comments.pageInfo.hasNextPage,false);
    assert.deepEqual(new Set([...page1[key].comments.nodes,...page2[key].comments.nodes].map(node=>node.body)),
      new Set(['Принято','Проверено']));
  }
  await rejected(await read(second,first),400,'INVALID_INPUT');
});

test('GraphQL issue security applies to a direct lookup, parent and link in the same operation',async t=>{
  const f=await issueFixture(t);
  const parent=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Закрытая сверка таможенных сборов'}),201);
  const child=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Подготовить накладную'}),201);
  await response(await f.request(f.member,'/issues/'+child.key+'/links','POST',{type:'blocks',targetKey:parent.key}),201);
  await f.db.pool.query(`WITH level AS (
    INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Бухгалтерия',ARRAY['role:admin']) RETURNING id
  ) UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`,[f.main.id,parent.id]);
  await f.db.pool.query('UPDATE issues SET parent_id=$1 WHERE id=$2',[parent.id,child.id]);
  const query=`query Allowlist($child:ID!,$parent:ID!) {
    child:issue(id:$child) { parent { id } links { nodes { issue { id } } } }
    parent:issue(id:$parent) { id }
  }`;
  const read=async (actor:typeof f.viewer,parentId:string)=>response<{data:unknown}>(
    await f.request(actor,'/graphql','POST',{query,variables:{child:child.id,parent:parentId}}),200,
  );
  const readViewer=await read(f.viewer,parent.id);
  assert.deepEqual(readViewer,{data:{child:{parent:null,links:{nodes:[]}},parent:null}});
  assert.deepEqual(readViewer,await read(f.viewer,randomUUID()));
  assert.deepEqual(await read(f.admin,parent.id),{data:{
    child:{parent:{id:parent.id},links:{nodes:[{issue:{id:parent.id}}]}},parent:{id:parent.id},
  }});
});

test('GraphQL pages the same projects as the REST catalogue for every kind of access',async t=>{
  const f=await issueFixture(t);
  await f.project('VAULT',f.outsider);
  const archived=await f.project('ARCHIVE',f.member);
  const trashed=await f.project('TRASH',f.member);
  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[archived.id]);
  await f.db.pool.query('UPDATE projects SET trashed_at=now() WHERE id=$1',[trashed.id]);
  const root=await f.user('root@taskcup.test');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[root.id]);
  type Row={key:string;name:string;archived:boolean};
  type Result={data:{projects:{nodes:Row[];pageInfo:{endCursor:string|null;hasNextPage:boolean}}}};
  const seen=new Map<string,string[]>();
  for (const [name,actor] of Object.entries({root,admin:f.admin,member:f.member,viewer:f.viewer,outsider:f.outsider})) {
    const rest=await response<{items:Row[]}>(await f.request(actor,'/projects?limit=50'),200);
    const graph:Row[]=[];
    for (let after:string|null=null,more=true;more;) {
      const {data}:Result=await response<Result>(await f.request(actor,'/graphql','POST',{
        query:'query($after:String){projects(first:1,after:$after){nodes{key name archived} pageInfo{endCursor hasNextPage}}}',variables:{after},
      }),200);
      graph.push(...data.projects.nodes);
      ({endCursor:after,hasNextPage:more}=data.projects.pageInfo);
    }
    assert.deepEqual(graph,rest.items.map(({key,name:title,archived:closed})=>({key,name:title,archived:closed})),name);
    seen.set(name,graph.map(({key})=>key).sort());
  }
  assert.deepEqual(seen.get('member'),['ARCHIVE','SHIP']);
  assert.deepEqual(seen.get('outsider'),['VAULT']);
  assert.ok(!seen.get('root')!.includes('TRASH'));
});
