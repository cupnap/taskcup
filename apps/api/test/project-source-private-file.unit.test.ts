import {test} from 'node:test';
import assert from 'node:assert/strict';
import {project,issue,comments,upload} from './fixtures/project-source-jira';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {fileMeta} from '../src/modules/peer-sync/providers/jira-project-details';

test('https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-comments/ checks every page for inherited attachment restrictions',async()=>{
  const readPage=async(path:string)=>{
    const params=new URL(path,'http://fixture.invalid').searchParams;
    const second=params.get('startAt')==='1';
    const raw=path.includes('/comment?')?{startAt:second?1:0,total:2,comments:[comments[second?1:0]]}:issue;
    return {headers:{},status:200,body:Buffer.from(JSON.stringify(raw))};
  };
  const transport={readPage} as PeerTransport;
  await assert.rejects(fileMeta(transport,project,issue,upload.id),e=>e instanceof SourceFailure && e.reason==='restricted-attachment');
});

test('the first verified binary reference identifies only comments containing that attachment',async()=>{
  const ref='c89b5beb-9ea1-43c0-9064-89baafe0c14d';
  const media={type:'mediaInline',attrs:{type:'file',id:ref}};
  const rows=[{...comments[0],body:{type:'doc',content:[media]}},{...comments[0],id:'10023'}];
  const transport={readPage:async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(
    path.includes('/comment?')?{startAt:0,total:2,comments:rows}:issue))})} as PeerTransport;
  const {attachmentInventory}=await import('../src/modules/peer-sync/providers/jira-project-details');
  const inventory=await attachmentInventory(transport,project,issue,undefined,undefined,new Map([[upload.id,ref]]));
  assert.deepEqual(inventory.get(upload.id)?.publicCommentIds,[comments[0]!.id]);
});
