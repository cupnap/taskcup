import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import type {SourcePerson} from '../src/modules/peer-sync/project-source';
import {convertAdf} from '../src/modules/peer-sync/providers/jira-adf';
import {jiraFieldValues} from '../src/modules/peer-sync/providers/jira-environment-fields';
import {jiraHistory} from '../src/modules/peer-sync/providers/jira-project-history';
import {clickUpFieldValues} from '../src/modules/peer-sync/providers/clickup-environment';
import {convertAsanaText} from '../src/modules/peer-sync/providers/asana-html';
import {userShape as asanaUser} from '../src/modules/peer-sync/providers/asana-http';
import {identityRef} from '../src/modules/peer-sync/providers/azure-devops-records';
import {user as clickUpUser} from '../src/modules/peer-sync/providers/clickup-http';
import {person as githubPerson,userShape as githubUser} from '../src/modules/peer-sync/providers/github-shapes';
import {graphUserShape,userShape as gitlabUser} from '../src/modules/peer-sync/providers/gitlab-project-shapes';
import {personShape as jiraPerson} from '../src/modules/peer-sync/providers/jira-project-http';
import {personShape as linearPerson} from '../src/modules/peer-sync/providers/linear-http';
import {user as mondayUser} from '../src/modules/peer-sync/providers/monday-shapes';
import {projectSourceKeys} from '../src/modules/peer-sync/providers/project-keys';
import {redminePerson} from '../src/modules/peer-sync/providers/redmine-http';
import {trelloPerson} from '../src/modules/peer-sync/providers/trello-project-boards';
import {person as youtrackPerson} from '../src/modules/peer-sync/providers/youtrack-http';

const address='oleg.skladskoy@example.test';
const guid='8c8c7d32-6b1b-47f4-b2e9-30b477b5ab3d';
type Reader=(name:string|undefined)=>SourcePerson;
// Every source as it describes a person, with the name field the person controls.
const readers:Record<string,Reader[]>={
  'jira-cloud':[name=>jiraPerson.parse({accountId:'5b10ac8d82e05b22cc7d4ef5',displayName:name,active:true,emailAddress:address})],
  github:[name=>githubPerson(githubUser.parse({id:583231,login:'oleg-wh',name,email:address}))],
  trello:[name=>trelloPerson({id:'5abbe4b7ddc1b351ef961414',fullName:name,username:'oleg_wh'},true)],
  // https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/get-work-item: uniqueName is the sign-in address.
  'azure-devops':[name=>identityRef.parse({id:guid,displayName:name,uniqueName:address})],
  linear:[name=>linearPerson.parse({id:guid,name:name??'',email:address,active:true})],
  youtrack:[name=>youtrackPerson.parse({id:'1-4',login:'oleg',fullName:name,email:address,banned:false}),
    name=>youtrackPerson.parse({id:'1-4',login:name,email:address,banned:false})],
  monday:[name=>mondayUser.parse({id:'4012689',name,email:address,enabled:true})],
  redmine:[name=>redminePerson.parse({id:7,name:name??''})],
  // https://developer.clickup.com/reference/gettask: username is null until the person accepts the invitation.
  clickup:[name=>clickUpUser.parse({id:81920,username:name??null,email:address})],
  gitlab:[name=>gitlabUser.parse({id:42,username:'oleg.wh',name,email:address,state:'active'}),
    name=>graphUserShape.parse({id:'gid://gitlab/User/42',username:'oleg.wh',name})],
  asana:[name=>asanaUser.parse({gid:'12345',name,email:address}),
    name=>convertAsanaText(`<body>Проверит <a data-asana-type="user" data-asana-gid="12345">@${name??''}</a></body>`,null,
      {baseUrl:'https://app.asana.com',projectKey:'WH'} as never).people[0]!],
};

test('every project source is checked for addresses in names',()=>{
  assert.deepEqual(Object.keys(readers).sort(),[...projectSourceKeys].sort());
});

for (const [provider,read] of Object.entries(readers)) {
  test(provider+' shows no address in place of a name and keeps it only for matching people',()=>{
    for (const person of read) {
      for (const name of [address,undefined,' '+address+' ','<'+address+'>','oleg@corp']) {
        const found=person(name);
        assert.doesNotMatch(found.name,/[^\s(]@/u,String(name));
        assert.ok(found.name.trim(),'a person always has a label');
        assert.ok(found.email===undefined || found.email===address);
      }
      assert.match(person('Олег Складской ('+address+')').name,/^Олег Складской(?: \(@oleg\.wh\))?$/u);
      assert.match(person('Олег Складской').name,/^Олег Складской(?: \(@oleg\.wh\))?$/u);
    }
  });
}

test('an address still matches people where the source gives it',()=>{
  for (const provider of ['azure-devops','clickup','linear','youtrack','monday','github','gitlab','asana','jira-cloud'])
    assert.equal(readers[provider]![0]!(undefined).email,address,provider);
});

test('providers build people only through the shared reader that removes addresses',()=>{
  const root=join(__dirname,'../src/modules/peer-sync/providers');
  const own=readdirSync(root).filter(name=>name.endsWith('.ts') && name!=='source-people.ts')
    .filter(name=>/\bactive:(?!z\.|boolean)/u.test(readFileSync(join(root,name),'utf8').replace(/sourcePerson\(\{[^}]*\}/gu,'')));
  assert.deepEqual(own,[]);
});

const body=(value:unknown)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(value))});

test('a mention, a person in a history entry and one in an unrecognized field show no address either',async()=>{
  const context={baseUrl:'https://jira.example',projectKey:'WH'};
  const mentioned=convertAdf({type:'doc',version:1,content:[{type:'paragraph',content:[
    {type:'mention',attrs:{id:'712020:oleg',text:'@'+address}},{type:'text',text:' проверит'}]}]},context);
  assert.equal(mentioned.text.trim(),'@712020:oleg проверит');
  // https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-changelog-bulkfetch-post
  const assigned={fieldId:'assignee',from:'712020:oleg',fromString:address,to:'712020:jane',toString:'Jane Doe'};
  const reviewers={fieldId:'customfield_10050',from:'[712020:oleg]',fromString:address+', Jane Doe',to:'',toString:''};
  const transport={readPostPage:async(path:string)=>body(path==='/issue/bulkfetch'
    ?{issues:[{id:'10002',key:'WH-1',fields:{project:{id:'10000'},security:null,assignee:null,customfield_10050:null}}]}
    :{issueChangeLogs:[{issueId:'10002',changeHistories:[{id:'10082',created:1492070429,author:null,items:[assigned,reviewers]}]}]})};
  const history=await jiraHistory(transport as never,{id:'10000',key:'WH',name:'Склад'},[{id:'10002',key:'WH-1'}],null,
    {fields:[{id:'customfield_10050',name:'Reviewers',kind:'people',global:true,multiple:true}]});
  assert.deepEqual(history.items[0]?.changes.map(change=>[change.field,change.from,change.to]),
    [['assignee','712020:oleg','Jane Doe'],['customfield_10050','Jane Doe','']]);
  const unknown=[{id:'customfield_1',name:'Approver',kind:'unknown' as const,global:true}];
  const jira=jiraFieldValues({customfield_1:{accountId:'712020:oleg',displayName:address}},{fields:unknown},context);
  assert.equal(jira.fields?.customfield_1,'712020:oleg');
  const clickUp=clickUpFieldValues([{id:'customfield_1',value:[{id:81920,username:address}]}],{fields:unknown});
  assert.equal(clickUp.customfield_1,'81920');
});
