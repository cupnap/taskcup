import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jiraReleases,jiraReleaseValues} from '../src/modules/peer-sync/providers/jira-environment-releases';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';

const docs='https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-';
const project={id:'10000',key:'PR',name:'Project'};
const version={id:'10000',name:'New Version 1',description:'An excellent version',released:true,archived:false,releaseDate:'2010-07-06'};
const component={id:'10000',name:'Component1',description:'This is a component'};
test(docs+'project-versions/ and '+docs+'project-components/ read each catalogue page once',async()=>{
  const paths:string[]=[];
  const transport={readPage:async(path:string)=>{
    const url=new URL(path,'http://fixture.invalid'),startAt=Number(url.searchParams.get('startAt'));
    paths.push(url.pathname+'#'+startAt);
    const values=url.pathname.endsWith('/component')?[component]:startAt?[]:[{...version,projectId:10000,overdue:true}];
    const isLast=url.pathname.endsWith('/component') || startAt>0;
    const body=Buffer.from(JSON.stringify({startAt,isLast,total:values.length,maxResults:1,values}));
    return {headers:{},status:200,body};
  }} as unknown as PeerTransport;
  const env=await jiraReleases(transport,project);
  assert.deepEqual(env,{versions:[version],components:[component]});
  assert.deepEqual(paths.sort(),['/project/10000/component#0','/project/10000/version#0','/project/10000/version#1']);
});
test(docs+'issues/ preserves visible empty memberships and skips withheld or deleted values',()=>{
  assert.deepEqual(jiraReleaseValues({fixVersions:[version],versions:[],components:[component,null]}),
    {fixVersions:['10000'],affectedVersions:[],components:['10000']});
  assert.deepEqual(jiraReleaseValues({versions:null}),{});
});
test(docs+'project-versions/ propagates Retry-After before applying a partial catalogue',async()=>{
  const transport={readPage:async()=>({headers:{'retry-after':'19'},status:429,body:Buffer.from('{}')})} as unknown as PeerTransport;
  await assert.rejects(jiraReleases(transport,project),e=>e instanceof SourceFailure && e.reason==='retry' && e.retryAfterMs===19000);
});
