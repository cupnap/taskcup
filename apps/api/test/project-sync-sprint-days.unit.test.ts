import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {SourceSprint} from '../src/modules/peer-sync/project-environment';
import {sprintsInZone} from '../src/modules/peer-sync/project-environment-sprint-days';
import {azureSprint} from '../src/modules/peer-sync/providers/azure-devops-environment';
import {githubSprint} from '../src/modules/peer-sync/providers/github-project-fields';
import {sprint as gitlabSprint} from '../src/modules/peer-sync/providers/gitlab-project-environment';
import {sourceSprint as youtrackSprint} from '../src/modules/peer-sync/providers/youtrack-sprints';

// Each source names the last day of a sprint from 13 to 24 January 2025 in its own way.
const sprints:Record<string,()=>SourceSprint>={
  // https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/classification-nodes/get-classification-nodes
  'Azure DevOps':()=>azureSprint({id:126392,name:'Sprint 1',attributes:{startDate:'2025-01-13T00:00:00Z',finishDate:'2025-01-24T00:00:00Z'}},'Sprint 1')!,
  // https://www.jetbrains.com/help/youtrack/devportal/api-entity-Sprint.html
  'YouTrack':()=>youtrackSprint({id:'109-1',name:'January',start:Date.UTC(2025,0,13),finish:Date.UTC(2025,0,24)}),
  // https://docs.github.com/public/fpt/schema.docs.graphql ProjectV2IterationFieldIteration
  'GitHub':()=>githubSprint('PVTIF_sprint',{id:'a1b2c3d4',title:'Iteration 1',startDate:'2025-01-13',duration:12},false),
};
const zones={'UTC':0,'Europe/Helsinki':2,'America/Los_Angeles':-8};
const hour=3_600_000,midnight=(day:number,offset:number)=>Date.UTC(2025,0,day)-offset*hour;
const dayIn=(zone:string,value:string)=>new Intl.DateTimeFormat('sv-SE',{timeZone:zone,dateStyle:'short'}).format(new Date(value));

for (const [zone,offset] of Object.entries(zones)) for (const [name,read] of Object.entries(sprints))
  test(name+': a sprint lasts through its last day in '+zone+' and is shown there as finished that day',()=>{
    const at=(now:number)=>sprintsInZone([read()],zone,now)[0]!;
    assert.deepEqual([at(midnight(13,offset)-1).state,at(midnight(13,offset)).state],['future','active']);
    assert.deepEqual([at(midnight(25,offset)-1).state,at(midnight(25,offset)-1).completeDate??null],['active',null]);
    const over=at(midnight(25,offset));
    assert.deepEqual([over.state,over.startDate,over.endDate],['closed','2025-01-13','2025-01-24']);
    assert.equal(Date.parse(over.completeDate!),midnight(25,offset)-1);
    assert.deepEqual([dayIn(zone,over.openDate!),dayIn(zone,over.completeDate!)],['2025-01-13','2025-01-24']);
  });

// https://docs.gitlab.com/api/iterations/: GitLab says itself whether an iteration is over.
for (const [zone,offset] of Object.entries(zones)) test('GitLab: a closed iteration is shown in '+zone+' as finished on its due date',()=>{
  const raw={id:53,title:null,description:null,start_date:'2025-01-13',due_date:'2025-01-24'} as const;
  const [over,current]=sprintsInZone([gitlabSprint({...raw,state:3}),gitlabSprint({...raw,state:2})],zone,midnight(30,offset));
  assert.deepEqual([over!.state,Date.parse(over!.completeDate!),current!.state,current!.completeDate??null],['closed',midnight(25,offset)-1,'active',null]);
});

test('a finish with a time of day belongs to the day it has where Taskcup shows it',()=>{
  const finish=Date.parse('2025-01-24T23:59:59+02:00'),sprint=youtrackSprint({id:'109-1',name:'January',start:Date.parse('2025-01-13T00:00:00+02:00'),finish});
  const [over]=sprintsInZone([sprint],'Europe/Helsinki',Date.parse('2025-01-25T00:30:00+02:00'));
  assert.deepEqual([over!.state,over!.startDate,over!.endDate,over!.completeDate],['closed','2025-01-13','2025-01-24','2025-01-24T21:59:59.999Z']);
});

test('a day that is shorter or longer than 24 hours ends at its own midnight',()=>{
  const ends=(day:string)=>sprintsInZone([{id:'1',name:'Change of clocks',state:'closed',calendar:'state',startDate:'2025-01-01',endDate:day}],'Europe/Helsinki')[0]!.completeDate;
  assert.deepEqual([ends('2025-03-30'),ends('2025-10-26')],['2025-03-30T20:59:59.999Z','2025-10-26T21:59:59.999Z']);
});

test('sprints with moments of their own stay as the source gives them',()=>{
  const jira:SourceSprint={id:'37',name:'Sprint 2',state:'closed',startDate:'2015-04-11T15:22:00.000+10:00',endDate:'2015-04-20T01:22:00.000+10:00',completeDate:'2015-04-20T11:04:00.000+10:00'};
  assert.deepEqual(sprintsInZone([jira],'America/Los_Angeles'),[jira]);
});
