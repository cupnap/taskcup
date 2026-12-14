import assert from 'node:assert/strict';
import test from 'node:test';
import {mailWrite,pullRequests,safeHttps,searchIssues} from '../shared/taskcup.ts';

const project='00000000-0000-4000-8000-000000000001';
const subject='Сбой выгрузки № 8924';
const body='Курьер сообщил: <b>ответ</b>\r\n[вложение](javascript:alert(1))';
const literal=(text:string)=>({type:'doc',version:1,content:text.split('\n').map(line=>({
  type:'paragraph',...(line&&{content:[{type:'text',text:line}]}),
}))});

test('Gmail and Outlook copy the selected text into a new issue as a literal document',()=>{
  assert.deepEqual(mailWrite({projectId:project,subject,body}),{
    path:'/api/projects/'+project+'/issues',method:'POST',body:{
      title:subject,description:literal(body.replace('\r\n','\n')),
    },
  });
});

test('Gmail and Outlook append to an existing issue and reject an ambiguous target',()=>{
  assert.deepEqual(mailWrite({issueKey:'ship-12',subject,body}),{
    path:'/api/issues/SHIP-12/comments',method:'POST',body:{
      body:literal(subject+'\n\n'+body.replace('\r\n','\n')),
    },
  });
  assert.throws(()=>mailWrite({projectId:project,issueKey:'SHIP-12',subject,body}));
  assert.throws(()=>mailWrite({issueKey:'../../SH-1',subject,body}));
  assert.deepEqual(mailWrite({projectId:project,subject,body,renderer:'plain'}).body,
    {title:subject,description:body.replace('\r\n','\n')});
});

test('VS Code and JetBrains use escaped keyset queries and the existing pull-request resource',()=>{
  const result=new URL(searchIssues('Выгрузка & склад','signed=value').path,'https://taskcup.test');
  assert.equal(result.pathname,'/api/issues/search');
  assert.equal(result.searchParams.get('q'),'Выгрузка & склад');
  assert.equal(result.searchParams.get('cursor'),'signed=value');
  assert.equal(pullRequests('ship-34','cursor').path,'/api/issues/SHIP-34/development/request?limit=20&cursor=cursor');
  assert.throws(()=>pullRequests('SHIP-3000000000'));
});

test('IDE external navigation accepts HTTPS and rejects credential-bearing or active URLs',()=>{
  assert.equal(safeHttps('https://git.example.test/projects/infra/merge_requests/7'),'https://git.example.test/projects/infra/merge_requests/7');
  for (const url of ['javascript:alert(1)','https://user:secret@taskcup.test','https://taskcup.test\\@wrong.test','//other.test','file:///tmp/example']) {
    assert.equal(safeHttps(url),null);
  }
});
