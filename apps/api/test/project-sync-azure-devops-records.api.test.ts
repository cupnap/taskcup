import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {IssueRemoteLink} from '@taskcup/shared';
import {available,catchUp,connectedSite,directSource,project,reports,start,transferProject} from './fixtures/azure-devops-transfer';
import {azureProject,resourceLink} from './fixtures/project-source-azure-devops';
import {response} from './issues-fixture';

const docs='https://learn.microsoft.com/en-us/rest/api/azure/devops/';

test(docs+'wit/classification-nodes/get-classification-nodes keeps iterations without dates as planned sprints',async t=>{
  const {source}=await directSource(t);
  const {sprints}=await source.environment!(project);
  assert.deepEqual(sprints?.find(sprint=>sprint.name==='Backlog'),{id:'126393',name:'Backlog',state:'future',calendar:'dates',startDate:null,endDate:null});
});

test('Azure DevOps transfers an iteration without dates as a planned sprint with its work items',async t=>{
  const f=await connectedSite(t);
  const item=f.state.items.find(row=>row.id===102)!;
  item.fields={...item.fields,'System.IterationId':126393,'System.IterationPath':'Fabrikam Fiber\\Backlog','System.AssignedTo':undefined};
  const pass=await transferProject(f);
  const {rows}=await f.db.pool.query(`SELECT s.name,s.status,s.start_date AS start,s.end_date AS end,
      (SELECT array_agg(i.number) FROM issues i WHERE i.board_sprint_id=s.id) AS issues
    FROM board_sprints s WHERE s.project_id=$1 ORDER BY s.name`,[pass.project]);
  assert.deepEqual(rows,[{name:'Backlog',status:'planned',start:null,end:null,issues:[102]},
    {name:'Sprint 1',status:'completed',start:rows[1]?.start,end:rows[1]?.end,issues:null}]);
  assert.deepEqual((await reports(f,pass.site,'unmapped')).filter(row=>row.id==='102' || row.id.startsWith('sprint:')),[]);
});

const linkTypes='https://learn.microsoft.com/en-us/azure/devops/boards/queries/link-type-reference';
const repository='278d5cd2-584d-4b63-824a-2ba458937249',sha='be67f8871a4d2c75f13a51c1d3c30ac0d74d4ef4';
const artifact=(kind:string,id:string)=>'vstfs:///Git/'+kind+'/'+azureProject.id+'%2f'+repository+'%2F'+id;

test(linkTypes+' reads commits, pull requests and hyperlinks as web links of the organization',async t=>{
  const {source,state,base}=await directSource(t);
  state.items.find(row=>row.id===102)!.relations.push(
    resourceLink('ArtifactLink',artifact('Commit',sha),65270,{name:'Fixed in Commit',comment:'First cut'}),
    resourceLink('ArtifactLink',artifact('PullRequestId','22'),65271,{name:'Pull Request'}),
    resourceLink('Hyperlink','https://wms.example/waybills?id=7&lang=ru',65272,{comment:'Накладная №7'}),
    resourceLink('Hyperlink','https://wms.example/shelves',65273),
    resourceLink('Hyperlink','\\\\files\\stock\\plan.xlsx',65274),
    resourceLink('ArtifactLink','vstfs:///Build/Build/4711',65275,{name:'Build'}),
    resourceLink('ArtifactLink','vstfs:///Git/PullRequestId/../../22',65276,{name:'Pull Request'}),
    resourceLink('ArtifactLink',artifact('Commit',sha).replace(repository,repository.replaceAll('-','').padEnd(36,'-')),65277,{name:'Fixed in Commit'}),
    {rel:'System.LinkTypes.Remote.Related',url:'https://dev.azure.com/contoso/_apis/wit/workItems/103',attributes:{isLocked:false}});
  const page=await source.issues(project,start,{projectKey:project.key});
  const issue=available(page.items.find(row=>row.id==='102'));
  const git=base+'/'+azureProject.id+'/_git/'+repository;
  const {links}=await source.details(project,issue,'attachment',null,{projectKey:project.key});
  assert.deepEqual(links,[
    {id:'65270',url:git+'/commit/'+sha,title:'Commit be67f887: First cut',summary:'Fixed in Commit'},
    {id:'65271',url:git+'/pullrequest/22',title:'Pull Request 22',summary:'Pull Request'},
    {id:'65272',url:'https://wms.example/waybills?id=7&lang=ru',title:'Накладная №7'},
    {id:'65273',url:'https://wms.example/shelves',title:'https://wms.example/shelves'},
    {id:'65274',url:'\\\\files\\stock\\plan.xlsx',title:'\\\\files\\stock\\plan.xlsx'}]);
  assert.deepEqual(issue.linkProblems,[{reason:'web-link',warnings:['build','pullrequestid','commit','remote-work-item']}]);
  assert.deepEqual(issue.links.map(link=>link.other.id),['103'],'a work item of another organization is not a work item of this project');
  const plain=available(page.items.find(row=>row.id==='101'));
  assert.ok(!('linkProblems' in plain),'an issue without such relations keeps its fingerprint');
});

test(linkTypes+' names work item links as Taskcup does',async t=>{
  const {source,state,base}=await directSource(t);
  const linked=(rel:string,id:number)=>({rel,url:base+'/_apis/wit/workItems/'+id,attributes:{isLocked:false}});
  state.items.find(row=>row.id===103)!.relations.push(linked('System.LinkTypes.Duplicate-Forward',101),linked('System.LinkTypes.Duplicate-Reverse',105),
    linked('System.LinkTypes.Dependency-Forward',106),linked('System.LinkTypes.Dependency-Reverse',107),linked('Microsoft.VSTS.Common.TestedBy-Forward',108));
  const page=await source.issues(project,start,{projectKey:project.key});
  assert.deepEqual(available(page.items.find(row=>row.id==='103')).links.map(link=>[link.type.name,link.inward?'inward':'outward',link.other.id]),[
    ['relates','inward','102'],['duplicates','inward','101'],['duplicates','outward','105'],
    ['blocks','outward','106'],['blocks','inward','107'],['TestedBy','outward','108']]);
});

test('Azure DevOps web links follow the source and leave the links of people alone',async t=>{
  const f=await connectedSite(t);
  const item=f.state.items.find(row=>row.id===102)!;
  item.relations.push(resourceLink('ArtifactLink',artifact('PullRequestId','22'),65271,{name:'Pull Request'}),
    resourceLink('Hyperlink','https://wms.example/shelves',65273),resourceLink('Hyperlink','https://wms.example/racks',65274),
    resourceLink('ArtifactLink','vstfs:///Build/Build/4711',65275,{name:'Build'}));
  const pass=await transferProject(f);
  assert.equal(pass.preview.problems.find(row=>row.reason==='web-link')?.count,1,'the preview already counts the link it cannot carry');
  const path='/issues/FF-102/remote-links';
  const links=async()=>(await response<{items:IssueRemoteLink[]}>(await f.request(f.admin,path),200)).items;
  const transferred=await links();
  assert.deepEqual(transferred.map(link=>link.object.title).sort(),['Pull Request 22','https://wms.example/racks','https://wms.example/shelves']);
  assert.deepEqual(await reports(f,pass.site,'web-link'),[{id:'102',reason:'web-link',key:'FF-102',warnings:['build']}]);
  const {rows:edges}=await f.db.pool.query(`SELECT count(*)::int AS count FROM issue_links l JOIN issues i ON i.id=l.source_id OR i.id=l.target_id
    WHERE i.project_id=$1 AND i.number=102`,[pass.project]);
  assert.deepEqual(edges,[{count:1}],'a related work item is one link, although both sides list it');

  await response(await f.request(f.admin,path+'/'+transferred.find(link=>link.object.url.endsWith('/racks'))!.id,'DELETE'),204);
  await response(await f.request(f.admin,path,'POST',{object:{url:'https://wms.example/shelves',title:'Стеллажи'}}),201);
  const touch=async()=>{
    f.state.now=new Date(f.state.now.getTime()+60_000);
    item.fields={...item.fields,'System.ChangedDate':f.state.now.toISOString(),'System.Title':'Запас '+f.state.now.toISOString()};
    await catchUp(f);
  };
  await touch();
  assert.deepEqual((await links()).map(link=>link.object.title).sort(),['Pull Request 22','https://wms.example/shelves','Стеллажи'],
    'a link deleted in Taskcup does not return while the source keeps it unchanged');
  item.relations=item.relations.filter(row=>!['65273','65275'].includes(String(row.attributes.id)));
  await touch();
  assert.deepEqual((await links()).map(link=>link.object.title).sort(),['Pull Request 22','Стеллажи']);
  assert.deepEqual(await reports(f,pass.site,'web-link'),[],'a report ends with its link');
});

test('Azure DevOps reports web links above the limit of an issue and keeps the rest',async t=>{
  const f=await connectedSite(t);
  f.state.items.find(row=>row.id===102)!.relations.push(...Array.from({length:102},(_,index)=>
    resourceLink('Hyperlink','https://wms.example/shelves/'+index,66000+index)));
  const pass=await transferProject(f);
  const {rows}=await f.db.pool.query('SELECT count(*)::int AS count FROM issue_remote_links l JOIN issues i ON i.id=l.issue_id WHERE i.project_id=$1',[pass.project]);
  assert.deepEqual(rows,[{count:100}]);
  const lost=await reports(f,pass.site,'link-attachment');
  assert.deepEqual(lost.map(row=>[row.key,row.warnings]),[['FF-102',['ISSUE_REMOTE_LINK_LIMIT']],['FF-102',['ISSUE_REMOTE_LINK_LIMIT']]]);
});

test('Azure DevOps does not store a link that carries access, and the report shows its address without the secret',async t=>{
  const f=await connectedSite(t);
  f.state.items.find(row=>row.id===102)!.relations.push(
    {rel:'Hyperlink',url:'https://wms.blob.example/plans/ramp.pdf?sv=2024-01-01&sig=c2VjcmV0LXNpZ25hdHVyZQ%3D%3D',attributes:{comment:'Ramp plan'}},
    {rel:'Hyperlink',url:'https://keeper:dock-password@wms.example/shelves',attributes:{}},resourceLink('Hyperlink','https://wms.example/racks',65274));
  const pass=await transferProject(f);
  const {rows}=await f.db.pool.query<{url:string}>("SELECT l.data->'object'->>'url' AS url FROM issue_remote_links l JOIN issues i ON i.id=l.issue_id WHERE i.project_id=$1",[pass.project]);
  assert.deepEqual(rows.map(row=>row.url),['https://wms.example/racks']);
  const {rows:lost}=await f.db.pool.query<{id:string;values:string[]}>("SELECT remote_id AS id,lost_values AS values FROM peer_project_reports WHERE site_id=$1 AND reason='secret-link'",[pass.site]);
  assert.deepEqual(lost.map(row=>row.values.at(-1)).sort(),['https://wms.blob.example/plans/ramp.pdf','https://wms.example/shelves']);
  assert.doesNotMatch(JSON.stringify(lost),/c2VjcmV0|dock-password|sig=/u);
});
