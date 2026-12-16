import assert from 'node:assert/strict';
import {test} from 'node:test';
import {previewProject} from '../src/modules/peer-sync/project-preview';
import {convertAdf} from '../src/modules/peer-sync/providers/jira-adf';
import {SourceFailure,type SourceItem,type SourcePage} from '../src/modules/peer-sync/project-source';
import {RescanSource} from './fixtures/project-source-rescan';

const project={id:'warehouse',key:'SHOP',name:'Warehouse'};
const planner={id:'planner',name:'Planner',active:false};
const reviewer={id:'reviewer',name:'Reviewer',active:true};
const specialist={id:'specialist',name:'Specialist',active:true};
const hidden={id:'hidden',name:'Hidden author',active:true};
const date='2025-03-01T04:05:06Z';
const body={text:'Checked',warnings:['unrecognized-cell']};
const issue={id:'10',key:'SHOP-19',title:'Партия товара',created:date,updated:date,description:{text:'',warnings:[]},
  author:planner,assignee:null,parent:null,priority:null,labels:[],links:[],type:{id:'task',name:'Task'},status:{id:'open',name:'Open'},
  availability:'available' as const,comments:3,attachments:1,worklogs:2};
const data={project,issues:[issue],people:[],details:new Map<string,SourceItem[]>(),files:new Map<string,Buffer>()};

class PreviewSource extends RescanSource {
  override async details(_project:{id:string;name:string;key:string},_issue:{id:string},kind:SourceItem['kind'],page:string|null=null):Promise<SourcePage<SourceItem>> {
    const attribution={created:date,updated:date,author:reviewer};
    if (kind==='comment') return page===null?{next:'tail',items:[
      {...attribution,kind,id:'c1',body,restricted:false},{...attribution,kind,id:'c2',body,author:hidden,restricted:true},
    ]}:{next:null,items:[{...attribution,kind,id:'c3',body,restricted:false}]};
    if (kind==='worklog') return {next:null,items:[
      {...attribution,kind,id:'w1',body,seconds:360,started:date,restricted:true,author:hidden},
      {...attribution,kind,id:'w2',body,seconds:90,started:date,restricted:false,author:specialist},
    ]};
    return {next:null,items:[{...attribution,kind,id:'a1',name:'Cargo',size:5,mediaType:'text/plain'}]};
  }
}

test('preview counts visible detail pages and lists historical authors eligible for manual mapping',async()=>{
  const report=await previewProject(new PreviewSource(data),project,[],false);
  assert.deepEqual(report.counts,{issues:1,comments:2,attachments:1,worklogs:1,people:3});
  assert.deepEqual(report.options.people.map(p=>p.id).sort(),['planner','reviewer','specialist']);
  assert.deepEqual(new Map(report.problems.map(p=>[p.reason,p.count])),new Map([
    ['restricted-comment',1],['restricted-worklog',1],['unknown-node',3],
  ]));
});

test('preview drops partial counts and people when an issue becomes inaccessible during detail pagination',async()=>{
  class Withheld extends PreviewSource {
    override async details(...args:Parameters<PreviewSource['details']>) {
      if (args[3]) throw new SourceFailure('unavailable');
      return super.details(...args);
    }
  }
  const report=await previewProject(new Withheld(data),project,[],false);
  assert.deepEqual(report.counts,{issues:0,comments:0,attachments:0,worklogs:0,people:0});
  assert.deepEqual(report.problems,[{reason:'unavailable',count:1}]);
});

test('preview excludes files that exceed the destination upload limit',async()=>{
  const report=await previewProject(new PreviewSource(data),project,[],false,undefined,4);
  assert.equal(report.counts.attachments,0);
  assert.deepEqual(report.problems.find(p=>p.reason==='attachment-size'),{reason:'attachment-size',count:1});
});

test('preview distinguishes unreported issue access from an explicit source restriction',async()=>{
  const source=new RescanSource({...data,issues:[{id:'10',key:'SHOP-19',availability:'restricted',securityUnknown:true},
    {id:'11',key:'SHOP-20',availability:'restricted'}]});
  const preview=await previewProject(source,project,[],false);
  assert.equal(preview.accessConfirmationRequired,true);
  assert.equal(preview.counts.issues,0);
  assert.deepEqual(preview.problems,[{reason:'unknown-access',count:1},{reason:'restricted',count:1}]);
});

test('preview matches Jira untranslated type names at the source level',async()=>{
  const type={id:'task',name:'Поставка',untranslatedName:'Shipment',level:'epic' as const};
  const source=new RescanSource({...data,environment:{types:[type]}});
  const preview=await previewProject(source,project,[
    {kind:'types',id:'standard',name:'Поставка',level:'standard'},
    {kind:'types',id:'epic',name:'Shipment',level:'epic'},
  ],false);
  assert.deepEqual(preview.options.types,[{id:'task',name:'Поставка',suggested:'epic'}]);
});

test('preview separates unmapped mentions from unsupported formatting and ignores pending Jira attachments',async()=>{
  const text=(...content:unknown[])=>convertAdf({version:1,type:'doc',content:[{type:'paragraph',content}]},
    {projectKey:'SHOP',baseUrl:'https://warehouse.example'});
  const mention={type:'mention',attrs:{id:'account:1',text:'@Склад'}};
  const media={type:'mediaInline',attrs:{type:'file',id:'4478e39c-cf9b-41d1-ba92-68589487cd75',collection:'MediaServicesSample'}};
  const comment={kind:'comment' as const,created:date,updated:date,author:reviewer,restricted:false};
  const source=new RescanSource({...data,issues:[{...issue,description:text(mention,media),comments:2,worklogs:0,attachments:0}],
    details:new Map([[issue.id,[{...comment,id:'c1',body:text(media)},
      {...comment,id:'c2',body:text(mention,{type:'newWidget',attrs:{title:'Склад'}})}]]])});
  const result=await previewProject(source,project,[],false);
  assert.deepEqual(new Map(result.problems.map(p=>[p.reason,p.count])),new Map([
    ['unmapped-mention',2],['unknown-node',1],
  ]));
});

test('preview distinguishes invalid documents and unsafe links from unsupported nodes',async()=>{
  const description=convertAdf({version:2,type:'doc',content:[{type:'paragraph',content:[
    {type:'text',text:'Поставка',marks:[{type:'link',attrs:{href:'data:text/plain,value'}}]},
  ]}]},{projectKey:'SHOP',baseUrl:'https://warehouse.example'});
  const source=new RescanSource({...data,issues:[{...issue,description,comments:0,worklogs:0,attachments:0}]});
  const result=await previewProject(source,project,[],false);
  assert.deepEqual(new Set(result.problems.map(p=>p.reason)),new Set(['invalid-document','unsafe-link']));
});
