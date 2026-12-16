import {test} from 'node:test';
import assert from 'node:assert/strict';
import {project,issue,publicFile,comments,upload} from './fixtures/project-source-jira';
import type {PeerTransport} from '../src/modules/peer-sync/remote-transport';
import {detailPage} from '../src/modules/peer-sync/providers/jira-project-details';

test('a later restricted text comment distinguishes an existing public attachment from an unverified upload',async()=>{
  const readPage=async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(path.includes('/comment?')
    ?{startAt:0,total:1,comments:[comments[1]]}:{...issue,fields:{...issue.fields,comment:{total:1},attachment:[upload,publicFile]}}))});
  const result=await detailPage({readPage,site:{baseUrl:'https://warehouse.example'}} as PeerTransport,project,issue,'attachment',null,{projectKey:project.key,knownFiles:new Set([upload.id])});
  assert.deepEqual(result.items.map(f=>Boolean(f.restricted)),[false,true]);
});

test('one file lost during final verification leaves confirmed neighbours in the batch',async()=>{
  const {Readable}=await import('node:stream');
  const {buffer}=await import('node:stream/consumers');
  const {jiraAttachmentBatch}=await import('../src/modules/peer-sync/providers/jira-project-attachments');
  const files=[upload,publicFile];
  const transport={site:{baseUrl:'https://warehouse.example'},readPage:async()=>({status:200,body:Buffer.from(JSON.stringify(
    {...issue,fields:{...issue.fields,comment:{total:0},attachment:[upload]}})),headers:{}}),
    readStream:async()=>({status:200,headers:{},stream:Readable.from(['cargo'])})} as unknown as PeerTransport;
  const batch=jiraAttachmentBatch(transport,project,issue,new Map(files.map(f=>[f.id,{...f,author:null,restricted:false,publicCommentIds:[]}])));
  for (const f of files) assert.equal((await buffer(await batch.read(f.id,5))).length,5);
  const missing:string[]=[];
  await batch.verify((id:string)=>missing.push(id));
  assert.deepEqual(missing,[publicFile.id]);
});

test('approval of ambiguous provenance does not override a subsequently identified restricted comment attachment',async()=>{
  const body={type:'doc',content:[{type:'mediaSingle',content:[{type:'media',attrs:{id:upload.id}}]}]};
  const readPage=async(path:string)=>({status:200,headers:{},body:Buffer.from(JSON.stringify(path.includes('/comment?')
    ?{startAt:0,total:1,comments:[{...comments[1],body}]}:{...issue,fields:{...issue.fields,comment:{total:1},attachment:[upload,publicFile]}}))});
  const result=await detailPage({readPage,site:{baseUrl:'https://warehouse.example'}} as PeerTransport,project,issue,'attachment',null,
    {projectKey:project.key,approvedFiles:new Set([upload.id,publicFile.id])});
  assert.deepEqual(result.items.map(f=>Boolean(f.restricted)),[true,false]);
});
