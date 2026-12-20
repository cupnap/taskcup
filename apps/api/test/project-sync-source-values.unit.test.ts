import assert from 'node:assert/strict';
import {test} from 'node:test';
import {githubStatus} from '../src/modules/peer-sync/providers/github-environment';
import {issueShape} from '../src/modules/peer-sync/providers/github-shapes';
import {linkShape} from '../src/modules/peer-sync/providers/gitlab-project-shapes';
import {sourceSprint,sprintState} from '../src/modules/peer-sync/providers/youtrack-sprints';

const user={login:'stock-planner',id:5101,type:'User'};
const githubIssue={id:3000005,number:5,title:'Списать брак',body:null,state:'closed',user,assignees:[],labels:[],milestone:null,comments:0,
  created_at:'2025-01-17T11:24:31Z',updated_at:'2025-01-17T12:10:00Z',type:null,parent_issue_url:null,sub_issues_summary:{total:0,completed:0,percent_completed:0}};

test('https://docs.github.com/en/rest/issues/issues: a state reason GitHub adds later keeps the issue and its closed state',()=>{
  const parsed=issueShape.safeParse({...githubIssue,state_reason:'resolved_elsewhere'});
  assert.ok(parsed.success,'the issue is not rejected');
  assert.deepEqual(githubStatus(parsed.data),{id:'closed',name:'Closed'});
  for (const [reason,status] of [['completed','closed'],['not_planned','closed-not-planned'],['duplicate','closed-duplicate']] as const)
    assert.equal(githubStatus(issueShape.parse({...githubIssue,state_reason:reason})).id,status);
});

test('https://docs.gitlab.com/api/issue_links/: a link type GitLab adds later stays a relation instead of failing the page',()=>{
  const link={id:502,iid:2,project_id:7,web_url:'https://gitlab.example/warehouse/stock/-/issues/2',issue_link_id:81,link_created_at:'2025-01-17T11:24:31Z'};
  assert.equal(linkShape.parse({...link,link_type:'is_duplicate_of'}).link_type,'relates_to');
  for (const type of ['relates_to','blocks','is_blocked_by']) assert.equal(linkShape.parse({...link,link_type:type}).link_type,type);
});

test('https://www.jetbrains.com/help/youtrack/devportal/api-entity-Sprint.html: the finish is the end date, so a sprint lasts through that day',()=>{
  const sprint={id:'109-1',name:'January',start:Date.UTC(2025,0,13),finish:Date.UTC(2025,0,24)};
  assert.equal(sprintState(sprint,Date.UTC(2025,0,24,12)),'active');
  assert.equal(sprintState(sprint,Date.UTC(2025,0,25)),'closed');
  assert.equal(sourceSprint(sprint,Date.UTC(2025,1,1)).completeDate,'2025-01-24T23:59:59.999Z');
});
