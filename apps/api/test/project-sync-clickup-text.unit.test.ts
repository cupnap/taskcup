import assert from 'node:assert/strict';
import {test} from 'node:test';
import {documentToText} from '@taskcup/shared';
import {clickUpIssueKey,clickUpProjectKey} from '../src/modules/peer-sync/providers/clickup-spaces';
import {clickUpComment,clickUpDescription} from '../src/modules/peer-sync/providers/clickup-text';
import {checklist} from './fixtures/project-source-clickup';

test('ClickUp spaces get stable project keys and tasks keep their IDs in issue keys',()=>{
  assert.equal(clickUpProjectKey('Mobile Squad','790'),'MS');
  assert.equal(clickUpProjectKey('Café','790'),'CAFE');
  assert.equal(clickUpProjectKey('Разработка','790'),'CU790');
  assert.equal(clickUpProjectKey('X','790'),'CU790');
  assert.equal(clickUpIssueKey('86a1b2c3d'),'CU86A1B2C3D-1');
});

test('a ClickUp Markdown description keeps checklist items as tasks with their source IDs',()=>{
  const text=clickUpDescription('**Count** the stock','Count the stock',[checklist]);
  assert.deepEqual(text.warnings,[]);
  const blocks=text.document!.content;
  assert.equal(blocks[0]?.type,'paragraph');
  const list=blocks.find(block=>block.type==='taskList');
  assert.ok(list?.type==='taskList');
  assert.deepEqual(list.content.map(item=>item.type==='taskItem'&&[item.attrs.localId,item.attrs.state]),[
    [checklist.items[0]!.id,'DONE'],[checklist.items[1]!.id,'TODO']]);
  assert.deepEqual(clickUpDescription(null,null,[]),{text:'',document:{type:'doc',version:1,content:[]},warnings:[]});
});

test('a ClickUp comment keeps inline marks, links and list lines',()=>{
  const body=clickUpComment([
    {text:'Checked '},{text:'shelf 4',attributes:{bold:true}},{text:' and '},{text:'the log',attributes:{link:'https://example.test/log'}},{text:'\n'},
    {text:'box one'},{text:'\n',attributes:{list:'bullet'}},{text:'box two'},{text:'\n',attributes:{list:'bullet'}},
    {text:'ship'},{text:'\n',attributes:{list:'checked'}},
  ],'Checked shelf 4 and the log\nbox one\nbox two\nship\n');
  assert.deepEqual(body.warnings,[]);
  const [first,bullets,tasks]=body.document!.content;
  assert.deepEqual(first,{type:'paragraph',content:[{type:'text',text:'Checked '},{type:'text',text:'shelf 4',marks:[{type:'strong'}]},
    {type:'text',text:' and '},{type:'text',text:'the log',marks:[{type:'link',attrs:{href:'https://example.test/log'}}]}]});
  assert.equal(bullets?.type,'bulletList');
  assert.equal(bullets?.type==='bulletList'&&bullets.content.length,2);
  assert.equal(tasks?.type,'taskList');
  assert.equal(documentToText(clickUpComment([],'plain only').document!),'plain only');
});
