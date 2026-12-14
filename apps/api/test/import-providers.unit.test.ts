import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ApiError} from '../src/core/errors';
import {convertProvider} from '../src/modules/import/providers';

function csv(rows: string[][], delimiter = ',') {
  return rows.map(row => row.map(cell => '"' + cell.replaceAll('"','""') + '"').join(delimiter)).join('\r\n');
}

test('Trello board JSON and commentCard — https://developer.atlassian.com/cloud/trello/rest/api-group-cards', () => {
  const id = '96bde367423aff001d3913f8';
  const member = {id:'acef001be693001a0b317e52',username:'nora-labs',fullName:'Nora Jensen'};
  const body = {
    cards:[{id,name:'Photograph seed trays',desc:'Снять общий план и крупные планы',due:'2024-07-18T21:16:47.183Z',closed:false,
      idList:'list-1',idMembers:[member.id],labels:[{id:'label-1',color:'pink',name:'Архив'},{id:'label-2',color:'blue',name:''}],
      attachments:[{name:'Схема лотков',url:'https://lab.example.test/trays/plan'}]},
    {id:'other-card',name:'Черновик',due:null,closed:true,idMembers:[],labels:[],attachments:[]}],
    lists:[{id:'list-1',name:'Field notes'}],members:[member],
    actions:[{type:'commentCard',date:'2024-07-18T21:16:47.183Z',memberCreator:member,
      data:{card:{id,name:'Photograph seed trays',idShort:38},text:'Include a ruler in each close-up.'}},
    {type:'updateCard',data:{card:{id},text:'Never a comment'}}],
  };
  assert.deepEqual(convertProvider('trello',JSON.stringify(body)),{issues:[
    {title:'Photograph seed trays',sourceId:id,description:'Снять общий план и крупные планы',dueDate:'2024-07-18',status:'Field notes',
      assignee:'nora-labs',labels:['Архив','blue'],attachments:['https://lab.example.test/trays/plan'],
      comments:[{body:'Include a ruler in each close-up.',author:'nora-labs',createdAt:'2024-07-18T21:16:47.183Z'}]},
    {title:'Черновик',sourceId:'other-card'},
  ]});
});

test('Asana CSV and JSON parent and tag shape — https://help.asana.com/s/article/project-importing-and-exporting', () => {
  const data = [
    {gid:'0000000000001112',name:'Подзадача',notes:'Первая\nстрока',parent:{gid:'0000000000001111',name:'Запуск'},
      assignee:{gid:'12',email:'anna@example.test',name:'Anna'},due_on:'2025-06-22',completed:false,
      tags:[{gid:'13',name:'Подготовка'}],memberships:[{section:{gid:'15',name:'Готово к работе'}}]},
    {gid:'0000000000001111',name:'Запуск',assignee:null,parent:null,completed:true},
  ];
  assert.deepEqual(convertProvider('asana',JSON.stringify({data})).issues,[
    {title:'Подзадача',sourceId:'0000000000001112',parent:'0000000000001111',description:'Первая\nстрока',
      assignee:'anna@example.test',dueDate:'2025-06-22',status:'Готово к работе',labels:['Подготовка']},
    {title:'Запуск',sourceId:'0000000000001111',status:'Completed'},
  ]);
  assert.deepEqual(convertProvider('asana',csv([
    ['Task ID','Name','Section/Column','Assignee','Assignee Email','Due Date','Tags','Notes','Parent Task'],
    ['0000000000001112','Подзадача','Готово к работе','Anna','anna@example.test','2025-06-22','Подготовка','Первая, строка','Запуск'],
    ['0000000000001111','Запуск','','','','','','',''],
  ])).issues,[
    {title:'Подзадача',sourceId:'0000000000001112',parent:'0000000000001111',description:'Первая, строка',
      assignee:'anna@example.test',dueDate:'2025-06-22',status:'Готово к работе',labels:['Подготовка']},
    {title:'Запуск',sourceId:'0000000000001111'},
  ]);
});

test('ClickUp task CSV with Unix dates and attachment arrays — https://help.clickup.com/hc/en-us/articles/6310551109527-Export-task-data', () => {
  assert.deepEqual(convertProvider('clickup',csv([
    ['Task ID','Task Name','Task Content','Task Type','Due date','Parent ID','Attachments','Assignees','Tags','Status','Priority','Time Estimated'],
    ['9abc','Запуск','Собрать,\r\nпроверить','Task','1750550400000','8def',
      '[{"title":"sunset beach pic.png","url":"https://example.test/sunset"},{"title":"mydog.png","url":"https://example.test/dog"}]',
      '[Example Assignee,Example Reviewer]','[tag 1,tag 2]','in progress','high','3600000'],
  ])).issues,[
    {title:'Запуск',sourceId:'9abc',description:'Собрать,\r\nпроверить',type:'Task',dueDate:'2025-06-22',parent:'8def',
      attachments:['https://example.test/sunset','https://example.test/dog'],assignee:'Example Assignee',
      labels:['tag 1','tag 2'],status:'in progress',priority:'high',originalEstimate:3600},
  ]);
});

test('monday board GraphQL JSON nested items and typed columns — https://developer.monday.com/api-reference/reference/items-page-other-types', () => {
  const board = {data:{boards:[{items_page:{items:[{
    id:'1234567890',name:'Собрать отчёт',creator:{email:'owner@example.test'},
    column_values:[
      {id:'color_1',type:'status',text:'Working on it',value:'{"index":1}'},
      {id:'deadline',type:'date',text:'2025-06-22',value:'{"date":"2025-06-22"}'},
      {id:'tag',type:'tags',text:null,display_value:'Design, Web'},
    ],
    updates:[{body:'<p>Сделано &amp; проверено</p>',text_body:'Сделано & проверено',creator:{email:'author@example.test'},
      created_at:'2025-06-21T14:00:00Z'}],
    subitems:[{id:'1234567891',name:'Сверить сумму',column_values:[],subitems:[]}],
  }]}}]}};
  assert.deepEqual(convertProvider('monday',JSON.stringify(board)).issues,[
    {title:'Собрать отчёт',sourceId:'1234567890',reporter:'owner@example.test',status:'Working on it',dueDate:'2025-06-22',
      labels:['Design','Web'],comments:[{body:'Сделано & проверено',author:'author@example.test',createdAt:'2025-06-21T14:00:00Z'}]},
    {title:'Сверить сумму',sourceId:'1234567891',parent:'1234567890'},
  ]);
  assert.deepEqual(convertProvider('monday',csv([
    ['Name','Subitems','Status','Date','Item ID'], ['Собрать отчёт','Сверить сумму','Done','2025-06-22','1234567890'],
  ])).issues,[{title:'Собрать отчёт',sourceId:'1234567890',status:'Done',dueDate:'2025-06-22'},
    {title:'Сверить сумму',sourceId:'1234567890:1',parent:'1234567890'}]);
});

test('Bugzilla XML preserves issue and public history — https://bugzilla.readthedocs.io/en/latest/integrating/api/Bugzilla/WebService/Bug.html', () => {
  const body = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE bugzilla SYSTEM "https://example.test/bugzilla.dtd">
<bugzilla version="5.0" urlbase="https://example.test/">
<bug><bug_id>35</bug_id><short_desc>Crash &amp; restart</short_desc><bug_status>NEW</bug_status>
<priority>P1</priority><assigned_to name="Anna">anna@example.test</assigned_to><reporter>bob@example.test</reporter>
<component>Frontend</component><version>2.1</version><keywords>ui, triage</keywords><dependson>36</dependson>
<long_desc><who>bob@example.test</who><bug_when>2020-03-09 19:41:51 +0000</bug_when><thetext>Первая строка</thetext></long_desc>
<long_desc isprivate="1"><who>bob@example.test</who><thetext>Private note</thetext></long_desc>
<long_desc><who>anna@example.test</who><bug_when>2020-03-09 20:00:00 +0000</bug_when><thetext>Исправлено</thetext></long_desc>
<attachment><attachid>2</attachid><desc>Report</desc></attachment></bug></bugzilla>`;
  assert.deepEqual(convertProvider('bugzilla',body).issues,[
    {title:'Crash & restart',sourceId:'35',description:'Первая строка',status:'NEW',priority:'P1',assignee:'anna@example.test',
      reporter:'bob@example.test',components:['Frontend'],versions:['2.1'],labels:['ui','triage'],
      links:[{target:'36',type:'blockedBy'}],comments:[{body:'Исправлено',author:'anna@example.test',
        createdAt:'2020-03-09T20:00:00.000Z'}],attachments:['https://example.test/attachment.cgi?id=2']},
  ]);
});

test('GitHub REST export excludes pull requests and preserves ID, label, milestone and login types — https://docs.github.com/en/rest/issues/issues#list-repository-issues', () => {
  const issue = {id:1,node_id:'fixture-rest-node',number:1347,title:'Error saving a draft',body:"Saving a draft clears the delivery date.",state:'open',
    user:{login:'example_fixture',id:1},assignee:{login:'example_fixture',id:1},assignees:[],milestone:{id:9999003,title:'v1.0'},
    labels:[{id:999999991,name:'bug',color:'f29513',default:true,description:'Something isn’t working'}],comments:1};
  assert.deepEqual(convertProvider('github',JSON.stringify([issue,{...issue,id:2,pull_request:{url:'https://example.test/pulls/2'}}])).issues,[
    {title:'Error saving a draft',sourceId:'fixture-rest-node',description:"Saving a draft clears the delivery date.",status:'open',
      reporter:'example_fixture',assignee:'example_fixture',labels:['bug'],versions:['v1.0']},
  ]);
  assert.deepEqual(convertProvider('github',JSON.stringify([{
    id:'fixture-graphql-node',number:17,title:'Ошибка',state:'CLOSED',author:{login:'example_fixture'},assignees:[{login:'fixture_bot'}],
    labels:[{name:'bug'}],milestone:null,comments:[{author:{login:'fixture_bot'},createdAt:'2025-06-21T14:00:00Z',body:'Проверено'}],
  }])).issues,[
    {title:'Ошибка',sourceId:'fixture-graphql-node',status:'CLOSED',reporter:'example_fixture',assignee:'fixture_bot',labels:['bug'],
      comments:[{body:'Проверено',author:'fixture_bot',createdAt:'2025-06-21T14:00:00Z'}]},
  ]);
});

test('Mantis XML export keeps public bugnotes, categories and versions — https://github.com/mantisbt/mantisbt/blob/master/plugins/XmlImportExport/pages/export.php', () => {
  const body = `<?xml version="1.0"?><mantis version="2.26.0" urlbase="https://example.test/" format="1"><issue>
  <id>27</id><summary>Проверка доступа</summary><description>Подробности</description><reporter id="1">login</reporter>
  <handler id="3">maintainer</handler><category id="4">API</category><status id="10">new</status>
  <priority id="30">normal</priority><fixed_in_version>1.2</fixed_in_version><bugnotes>
  <bugnote><id>9</id><reporter id="3">maintainer</reporter><note>Проверено</note><view_state id="10">public</view_state>
  <date_submitted>1750550400</date_submitted><time_tracking>90</time_tracking></bugnote>
  <bugnote><note>private</note><view_state id="50">private</view_state></bugnote></bugnotes></issue></mantis>`;
  assert.deepEqual(convertProvider('mantis',body).issues,[
    {title:'Проверка доступа',sourceId:'27',description:'Подробности',reporter:'login',assignee:'maintainer',
      components:['API'],status:'new',priority:'normal',versions:['1.2'],
      comments:[{body:'Проверено',author:'maintainer',createdAt:'2025-06-22T00:00:00.000Z'}],
      worklogs:[{startedAt:'2025-06-22T00:00:00.000Z',seconds:5400,author:'maintainer'}]},
  ]);
});

test('Redmine offline JSON with journals, relations and files — https://www.redmine.org/projects/redmine/wiki/rest_issues', () => {
  const body = {total_count:1,offset:0,limit:25,issues:[{
    id:55,subject:'Уточнение требований',description:'Описание',tracker:{id:2,name:'Feature'},status:{id:1,name:'New'},
    priority:{id:4,name:'Normal'},author:{id:9,name:'Reporter'},assigned_to:{id:12,name:'Author'},
    parent:{id:54},fixed_version:{id:2,name:'1.0'},category:{id:24,name:'Web'},due_date:'2025-06-22',
    estimated_hours:1.5,relations:[{id:1,issue_id:55,issue_to_id:54,relation_type:'relates',delay:null}],
    journals:[{id:99,notes:'Изменение проекта',created_on:'2025-06-21T14:00:00Z',user:{id:9,name:'Reporter'},private_notes:false},
      {id:100,notes:'internal only',private_notes:true}],
    attachments:[{id:17,filename:'index.txt',content_url:'https://example.test/attachments/download/17/index.txt'}],
  }]};
  assert.deepEqual(convertProvider('redmine',JSON.stringify(body)).issues,[
    {title:'Уточнение требований',sourceId:'55',description:'Описание',type:'Feature',status:'New',priority:'Normal',
      reporter:'Reporter',assignee:'Author',parent:'54',versions:['1.0'],components:['Web'],dueDate:'2025-06-22',originalEstimate:5400,
      links:[{target:'54',type:'relates'}],comments:[{body:'Изменение проекта',author:'Reporter',createdAt:'2025-06-21T14:00:00Z'}],
      attachments:['https://example.test/attachments/download/17/index.txt']},
  ]);
});

test('Trac CSV and TSV reports retain quoted summaries and component/version fields — https://trac.edgewall.org/wiki/TracReports', () => {
  const table = [['ticket','summary','type','priority','status','owner','reporter','component','version','keywords','description'],
    ['51','Crash, when saving','defect','major','assigned','anna','bob','UI','0.12','ui;triage','Первая\nвторая']];
  for (const delimiter of [',','\t']) assert.deepEqual(convertProvider('trac',csv(table,delimiter)).issues,[
    {title:'Crash, when saving',sourceId:'51',type:'defect',priority:'major',status:'assigned',
      assignee:'anna',reporter:'bob',components:['UI'],versions:['0.12'],labels:['ui','triage'],description:'Первая\nвторая'},
  ]);
});

test('Pivotal Tracker CSV preserves repeated columns — https://litetracker.com/help/api/rest/v5.html#projects_project_id_export', () => {
  assert.deepEqual(convertProvider('pivotal',csv([
    ['Id','Title','Labels','Type','Estimate','Priority','Current State','Deadline','Requested By','Description','Owned By','Owned By','Comment','Comment'],
    ['551','Schedule a spare delivery vehicle','dispatch, staffing','feature','1','p3 - Low','unscheduled','Jun 22, 2025',
      'Example Dispatcher','Use an insured vehicle.','Example Coordinator','Example Scheduler','Первый','Второй'],
  ])).issues,[
    {title:'Schedule a spare delivery vehicle',sourceId:'551',labels:['dispatch','staffing'],type:'feature',storyPoints:1,
      priority:'p3 - Low',status:'unscheduled',dueDate:'2025-06-22',reporter:'Example Dispatcher',description:'Use an insured vehicle.',
      assignee:'Example Coordinator',comments:[{body:'Первый'},{body:'Второй'}]},
  ]);
});

test('FogBugz offline search JSON and XML — https://support.fogbugz.com/article/55766-fogbugz-api-listing-searching-and-viewing-cases', () => {
  const output = {title:'"Welcome to FogBugz" Sample Case',sourceId:'12',assignee:'Anna',status:'Active'};
  assert.deepEqual(convertProvider('fogbugz',JSON.stringify({
    data:{cases:[{ixBug:12,sTitle:output.title,sPersonAssignedTo:'Anna',sStatus:'Active',fOpen:true}]},
  })).issues,[output]);
  assert.deepEqual(convertProvider('fogbugz',`<response><cases count="1"><case ixBug="12">
    <sTitle><![CDATA[${output.title}]]></sTitle><sPersonAssignedTo>Anna</sPersonAssignedTo><sStatus>Active</sStatus>
  </case></cases></response>`).issues,[output]);
});

test('provider import rejects malformed envelopes and DTD entities with a safe 400', () => {
  const bad: Parameters<typeof convertProvider>[] = [
    ['trello','{"cards":42}'], ['asana','null'], ['github','['],
    ['bugzilla','<!DOCTYPE bugzilla [<!ENTITY e SYSTEM "file:///private">]><bugzilla><bug>&e;</bug></bugzilla>'],
    ['redmine','<issues><issue></issues>'], ['trac','Random,Column\nvalue,value'],
  ];
  for (const [format,input] of bad) {
    assert.throws(() => convertProvider(format,input), error => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.getStatus(),400);
      assert.deepEqual(error.getResponse(),{error:{
        code:'IMPORT_INVALID_PROVIDER',message:'Invalid export file for the selected provider',details:undefined,
      }});
      return true;
    });
  }
});

test('Bugzilla XML with inline declarations and newest-first comments — https://github.com/bugzilla/bugzilla/blob/master/template/en/default/bug/show.xml.tmpl', () => {
  const body = `<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>
  <!DOCTYPE bugzilla [
    <!ELEMENT bugzilla (bug+)>
    <!ATTLIST bugzilla version CDATA #REQUIRED>
    <!ELEMENT bug (bug_id,short_desc,long_desc*)>
  ]>
  <bugzilla version="5.0"><bug><bug_id>8</bug_id><short_desc>Новая ошибка</short_desc>
  <estimated_time>2.25</estimated_time><remaining_time>1.00</remaining_time><deadline>2025-06-23</deadline>
  <keywords>triage</keywords><keywords>diagnostics</keywords><dup_id>7</dup_id>
  <long_desc isprivate="0"><comment_count>1</comment_count><who>anna@example.test</who>
    <bug_when>2025-06-22 10:00:00 +0200</bug_when><work_time>1.25</work_time><thetext>Воспроизведено</thetext></long_desc>
  <long_desc isprivate="0"><comment_count>0</comment_count><thetext>Шаги воспроизведения</thetext></long_desc>
  </bug></bugzilla>`;
  assert.deepEqual(convertProvider('bugzilla',body).issues,[
    {sourceId:'8',title:'Новая ошибка',description:'Шаги воспроизведения',originalEstimate:8100,remainingEstimate:3600,dueDate:'2025-06-23',
      labels:['triage','diagnostics'],links:[{target:'7',type:'duplicates'}],
      comments:[{body:'Воспроизведено',author:'anna@example.test',createdAt:'2025-06-22T08:00:00.000Z'}],
      worklogs:[{seconds:4500,author:'anna@example.test',startedAt:'2025-06-22T08:00:00.000Z'}]},
  ]);
});
