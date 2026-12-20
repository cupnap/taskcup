import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceIssue} from '../src/modules/peer-sync/project-source';
import {readTask,renderTask} from '../src/modules/peer-sync/providers/clickup-tasks';
import {projectSourceKeys} from '../src/modules/peer-sync/providers/project-keys';
import {cardIssue} from '../src/modules/peer-sync/providers/trello-project-cards';
import {alex,bulkTask,remoteProject} from './fixtures/project-source-clickup';
import {board,card,member} from './fixtures/project-source-trello';

const transferred='a transfer test reads several people';
const environment={fields:[],statuses:[]};
// Every source and how many people one issue can be assigned to there.
const sources:Record<string,(()=>SourceIssue)|string>={
  'jira-cloud':'https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/: one assignee',
  linear:'https://linear.app/developers/graphql: one assignee',
  asana:'https://developers.asana.com/reference/tasks: one assignee',
  'azure-devops':'https://learn.microsoft.com/en-us/azure/devops/boards/queries/query-by-date-or-current-iteration: System.AssignedTo holds one identity',
  redmine:'https://www.redmine.org/projects/redmine/wiki/Rest_Issues: one assigned_to',
  youtrack:'a field with several users is not the assignee role and stays a people field',
  github:transferred,gitlab:transferred,monday:transferred,
  // https://developer.clickup.com/reference/gettask
  clickup:()=>renderTask(readTask({...bulkTask(1,false).row,assignees:[alex,{...alex,id:204,username:'Dock Lead',email:'lead@example.test'}]}),
    {id:remoteProject,key:'PRODUCT',name:'Product'},{projectKey:'PRODUCT',environment}),
  // https://developer.atlassian.com/cloud/trello/rest/api-group-cards/: idMembers
  trello:()=>{
    const lead={...member,id:'5abbe4b7ddc1b351ef969999',fullName:'Dock Lead',username:'docklead'};
    return cardIssue(card(7,{idMembers:[member.id,lead.id],members:[member,lead]}),{id:board.id,key:'WH',name:board.name},new Map(),{projectKey:'WH'});
  },
};

test('every project source says how many people an issue can be assigned to',()=>{
  assert.deepEqual(Object.keys(sources).sort(),[...projectSourceKeys].sort());
});

for (const [provider,read] of Object.entries(sources)) if (typeof read==='function') test(provider+' keeps every assignee of an issue',()=>{
  const issue=read();
  assert.ok(issue.availability==='available' && issue.assignee);
  assert.deepEqual(issue.environment?.otherAssignees?.map(person=>person.name),['Dock Lead']);
  assert.equal(issue.participants?.length,2,'everyone can be mapped to a Taskcup account');
});
