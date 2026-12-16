import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentToText,type IssueComment,type RichDocument} from '@taskcup/shared';
import {convertAdf} from '../src/modules/peer-sync/providers/jira-adf';
import {created,origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {response} from './issues-fixture';
import {until} from './fixtures/webhooks';

test('a transferred Jira description and comment preserve all 32,767 characters through storage, reads and TQL',async t=>{
  const source=new PassSource(1);
  source.withDetails=true;
  const context={projectKey:origin.key,baseUrl:'https://warehouse.example'};
  const prefix='накладная 😀 '.repeat(2729)+' '.repeat(7);
  const longText=(end:string)=>prefix+end;
  const body=(text:string)=>convertAdf({type:'doc',version:1,
    content:[{type:'paragraph',content:[{type:'text',text}]}]},context);
  const description=longText('warehouseend'),comment=longText('dispatchnote');
  assert.equal(Array.from(description).length,32_767);
  assert.equal(Array.from(comment).length,32_767);
  source.issue=number=>({...sourceIssue(number),description:body(description)});
  source.detailsByKind.comment=[{kind:'comment',id:'warehouse-comment',author:null,created,updated:created,
    restricted:false,body:body(comment)}];
  const f=await passFixture(t,source);
  await f.start();
  await f.phase('changes');
  const key=source.issue(1).key;
  const card=await response<{descriptionDocument:RichDocument}>(await f.request(f.admin,'/issues/'+key),200);
  assert.equal(documentToText(card.descriptionDocument),description);
  const comments=await until(async()=>{
    const page=await response<{items:IssueComment[]}>(await f.request(f.admin,'/issues/'+key+'/comments'),200);
    return page.items.length ? page.items : undefined;
  },'the Jira comment is available',12_000);
  assert.equal(documentToText(comments[0]!.bodyDocument),comment);
  for (const q of ['description ~ "warehouseend"','comment ~ "dispatchnote"']) {
    const page=await response<{items:{key:string}[]}>(await f.request(f.admin,'/query/search?'+new URLSearchParams({q})),200);
    assert.deepEqual(page.items.map(row=>row.key),[key],q);
  }
});
