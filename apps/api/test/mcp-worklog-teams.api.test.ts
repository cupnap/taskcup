import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {issueToolClient} from './mcp-issues-client';
import {issueFixture,response} from './issues-fixture';

const startedAt='2026-10-06T07:30:00.000Z';

test('MCP worklog tools log and read time through the worklog permissions of REST',async t=>{
  const f=await issueFixture(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить пломбы рефрижератора'}),201);
  const member=await issueToolClient(f,f.member);
  const viewer=await issueToolClient(f,f.viewer);
  const outsider=await issueToolClient(f,f.outsider);
  const logged=await member<{id:string;seconds:number;comment:string}>('addWorklogToIssue',{
    issueKey:issue.key,seconds:5400,startedAt,comment:'Проверил пломбы на воротах №3'});
  assert.equal(logged.seconds,5400);
  assert.equal(logged.comment,'Проверил пломбы на воротах №3');
  const page=await viewer<{items:{id:string;seconds:number}[]}>('getIssueWorklogs',{issueKey:issue.key});
  assert.deepEqual(page.items.map(item=>[item.id,item.seconds]),[[logged.id,5400]]);
  const rest=await response<{items:{id:string}[]}>(await f.request(f.viewer,'/issues/'+issue.key+'/worklogs'),200);
  assert.deepEqual(rest.items.map(item=>item.id),[logged.id]);
  assert.equal((await viewer<{status:number}>('addWorklogToIssue',{issueKey:issue.key,seconds:600,startedAt},false)).status,403);
  const hidden=await outsider<{status:number}>('getIssueWorklogs',{issueKey:issue.key},false);
  assert.deepEqual(hidden,await outsider('getIssueWorklogs',{issueKey:'SHIP-999999'},false));
  assert.equal(hidden.status,404);
  assert.equal((await outsider<{status:number}>('addWorklogToIssue',{issueKey:issue.key,seconds:600,startedAt},false)).status,404);
  for(const input of [{issueKey:issue.key,seconds:-5,startedAt},{issueKey:issue.key,seconds:600,startedAt:'вчера'},{issueKey:'мусор',seconds:60,startedAt}])
    assert.equal((await member<{status:number}>('addWorklogToIssue',input,false)).status,400);
});

test('MCP team tools find and read teams for the Team field and hide archived and unknown teams',async t=>{
  const f=await issueFixture(t);
  const team=await response<{id:string;name:string}>(await f.request(f.member,'/teams','POST',{name:'Смена приёмки склада'}),201);
  await response(await f.request(f.member,'/teams/'+team.id+'/members/'+f.viewer.id,'PUT'),200);
  const viewer=await issueToolClient(f,f.viewer,['read']);
  const found=await viewer<{items:{id:string;name:string}[]}>('lookupTeams',{q:'приёмки'});
  assert.deepEqual(found.items.map(item=>item.id),[team.id]);
  const profile=await viewer<{id:string;members:{id:string}[]}>('getTeam',{teamId:team.id});
  assert.equal(profile.id,team.id);
  assert.ok(profile.members.some(person=>person.id===f.viewer.id));
  const missing=await viewer<{status:number}>('getTeam',{teamId:randomUUID()},false);
  assert.equal(missing.status,404);
  assert.equal((await viewer<{status:number}>('getTeam',{teamId:'мусор'},false)).status,400);
  assert.equal((await viewer<{status:number}>('lookupTeams',{q:'x'.repeat(300)},false)).status,400);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Принять паллеты'}),201);
  const member=await issueToolClient(f,f.member);
  const edited=await member<{extensions?:{team?:unknown}}>('editIssue',{issueKey:issue.key,fields:{extensions:{team:team.id}}});
  assert.ok(JSON.stringify(edited.extensions?.team).includes(team.id));
  await response(await f.request(f.member,'/teams/'+team.id,'DELETE'),204);
  assert.deepEqual((await viewer<{items:unknown[]}>('lookupTeams',{q:'приёмки'})).items,[]);
});
