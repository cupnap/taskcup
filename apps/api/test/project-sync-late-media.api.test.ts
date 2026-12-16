import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentReferences,type RichDocument} from '@taskcup/shared';
import {convertAdf} from '../src/modules/peer-sync/providers/jira-adf';
import type {SourceIssueIdentity,SourceItem,SourceProject,SourceRenderContext} from '../src/modules/peer-sync/project-source';
import {created,origin,passFixture,PassSource} from './fixtures/project-sync-pass';
import {until} from './fixtures/webhooks';

const media='4478e39c-cf9b-41d1-ba92-68589487cd75';
const adf={version:1,type:'doc',content:[{type:'mediaSingle',content:[{type:'media',attrs:{id:media,type:'file',alt:'scan.png'}}]}]};
const rendering={projectKey:origin.key,baseUrl:'https://warehouse.example'};

class LateMediaSource extends PassSource {
  commentReads=0;

  async details(project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null,context?:SourceRenderContext) {
    const result=await super.details(project,issue,kind,page);
    if (kind!=='comment') return result;
    this.commentReads++;
    const references=await context?.attachmentReferences?.([issue.id]);
    const attachments=new Map(references?.get(issue.id)?.map(file=>[file.reference,file.localId]));
    return {...result,items:result.items.map(item=>item.kind==='comment'?{...item,body:convertAdf(adf,{...rendering,attachments})}:item)};
  }

  async attachment(_project?:SourceProject,_issue?:SourceIssueIdentity,_id?:string,_limit?:number,onReference?:(value:string)=>void) {
    onReference?.(media);
    return super.attachment();
  }
}

test('an attachment retry re-renders an existing comment at the same source revision',async t=>{
  const source=new LateMediaSource(1);
  source.withDetails=true;
  source.detailsByKind.comment=[{kind:'comment',id:'warehouse-comment',author:null,created,updated:created,
    restricted:false,body:convertAdf(adf,rendering)}];
  const f=await passFixture(t,source);
  await f.start();
  const pass=await f.phase('changes');
  const readComment=async()=>(await f.db.pool.query<{id:string;body_doc:RichDocument}>(
    'SELECT id,body_doc FROM issue_comments WHERE issue_id IN (SELECT issue_id FROM peer_sync_bindings WHERE site_id=$1)',
    [pass.site_id])).rows[0];
  const initial=await until(readComment,'the comment with an unresolved image was copied',12_000);
  assert.deepEqual(documentReferences(initial.body_doc).mediaIds,[]);
  const reads=source.commentReads;
  source.detailsByKind.attachment=[{kind:'attachment',id:'missing-file',name:'scan.txt',size:3,mediaType:'text/plain',
    created,updated:created,author:null}];
  await f.db.pool.query(`INSERT INTO peer_project_detail_pages(site_id,binding_id,kind)
    SELECT site_id,id,'attachment' FROM peer_sync_bindings WHERE site_id=$1`,[pass.site_id]);
  await f.wake();
  const localFile=await until(async()=>{
    const row=(await f.db.pool.query<{local_id:string}>(`SELECT r.local_id FROM peer_sync_items r
      JOIN peer_sync_bindings b ON b.id=r.binding_id WHERE b.site_id=$1 AND r.kind='attachment'`,[pass.site_id])).rows[0];
    return row?.local_id;
  },'the late attachment was copied',12_000);
  await until(async()=>source.commentReads>reads||undefined,'the attachment receipt did not queue a fresh comment read',12_000);
  const updated=await until(async()=>{
    const comment=await readComment();
    return comment && documentReferences(comment.body_doc).mediaIds.includes(localFile)?comment:undefined;
  },'the comment did not resolve its saved attachment',12_000);
  assert.equal(updated.id,initial.id);
});
