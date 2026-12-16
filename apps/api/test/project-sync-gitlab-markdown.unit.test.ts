import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentReferences} from '@taskcup/shared';
import {convertMarkdown,uploadPath,uploadReferences} from '../src/modules/peer-sync/providers/gitlab-markdown';
import {gitlabIid,gitlabProjectKey,linkedIssueKey} from '../src/modules/peer-sync/providers/gitlab-project-scope';
import {SourceFailure} from '../src/modules/peer-sync/project-source';

const scope={projectId:'7',baseUrl:'https://gitlab.example',webUrl:'https://gitlab.example/logistics/warehouse'};
const localFile='7c1e5d2a-3b4f-4c6d-8e9f-0a1b2c3d4e5f';
const first='66dbcd21ec5d24ed6ea225176098d52b',second='0f1e2d3c4b5a69788796a5b4c3d2e1f0',foreign='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

test('https://docs.gitlab.com/api/project_markdown_uploads/ links of this project become files, other sites stay links',()=>{
  const markdown=['![scan](/uploads/'+first+'/scan.png)','[sheet]('+scope.webUrl+'/uploads/'+second+'/stock%20sheet.xlsx)',
    '![again](/-/project/7/uploads/'+first+'/scan.png)','[elsewhere](https://other.example/team/app/uploads/'+foreign+'/x.txt)',
    '[other project](/-/project/8/uploads/'+foreign+'/y.txt)'].join('\n\n');
  assert.deepEqual(uploadReferences(markdown,scope),[{secret:first,filename:'scan.png'},{secret:second,filename:'stock sheet.xlsx'}]);
  assert.equal(uploadPath('7',{secret:second,filename:'stock sheet.xlsx'}),'/projects/7/uploads/'+second+'/stock%20sheet.xlsx');
  const mapped=convertMarkdown(markdown,{...scope,issueKey:'WAREHOUSE-1',files:new Map([[first,localFile]])});
  assert.ok(mapped.document);
  assert.deepEqual([...new Set(documentReferences(mapped.document).mediaIds)],[localFile]);
  assert.deepEqual(mapped.warnings,['unmapped-attachment']);
  const body=JSON.stringify(mapped.document);
  for (const link of [scope.webUrl+'/uploads/'+second+'/stock%20sheet.xlsx','https://other.example/team/app/uploads/'+foreign+'/x.txt'])
    assert.ok(body.includes(link),link);
});

test('GitLab paths produce Taskcup project and issue keys',()=>{
  assert.equal(gitlabProjectKey('warehouse'),'WAREHOUSE');
  assert.equal(gitlabProjectKey('stock-control.v2'),'STOCKCONTR');
  assert.equal(gitlabProjectKey('2025-audit'),'P2025AUDIT');
  assert.equal(gitlabProjectKey('x'),'PX');
  assert.equal(linkedIssueKey('https://gitlab.example/logistics/returns/-/issues/42',42),'RETURNS-42');
  assert.equal(gitlabIid({key:'WAREHOUSE'},'WAREHOUSE-17'),17);
  assert.throws(()=>gitlabIid({key:'WAREHOUSE'},'RETURNS-17'),error=>error instanceof SourceFailure && error.reason==='unavailable');
});
