import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

// Response shapes follow the Redmine API templates (app/views/**/*.api.rsb): optional references are
// omitted when unset, plain values are rendered as null, timestamps use UTC xmlschema and ids are numbers.
export const redmineDocs='https://www.redmine.org/projects/redmine/wiki/Rest_';
export const redmineProject={id:7,name:'Склад и отгрузки',identifier:'warehouse-ops',description:'',homepage:'',status:1,
  is_public:false,inherit_members:false,created_on:'2024-11-02T08:00:00Z',updated_on:'2025-01-17T11:24:31Z'};
export const sourceProject={id:'7',key:'WO',name:'Склад и отгрузки'};
export const created='2025-01-17T11:24:31Z';
export const served='Sat, 18 Jan 2025 15:30:45 GMT';
export const planner={id:5,name:'Ирина Планова'};
export const picker={id:6,name:'Пётр Сборщик'};
const project={id:7,name:redmineProject.name};
const bug={id:1,name:'Bug'},feature={id:2,name:'Feature'};
const fresh={id:1,name:'New',is_closed:false},working={id:2,name:'In Progress',is_closed:false};
export const upload={id:31,filename:'waybill.txt',filesize:5,content_type:'text/plain',description:'',
  content_url:'https://redmine.example/attachments/download/31/waybill.txt',author:planner,created_on:created};
export const publicNote={id:201,user:planner,notes:'Проверил остатки на складе',created_on:created,updated_on:created,private_notes:false,
  details:[{property:'attr',name:'status_id',old_value:'1',new_value:'2'},{property:'cf',name:'4',old_value:null,new_value:'High'}]};
export const privateNote={id:202,user:picker,notes:'Поставщик просил не разглашать цену',created_on:created,updated_on:created,private_notes:true,details:[]};
const statusOnly={id:203,user:picker,notes:'',created_on:created,updated_on:created,private_notes:false,
  details:[{property:'attr',name:'assigned_to_id',old_value:null,new_value:'6'}]};

export function issueRow(id:number,extra:Record<string,unknown>) {
  return {id,project,tracker:bug,status:fresh,priority:{id:2,name:'Normal'},author:planner,subject:'Задача '+id,description:null,
    start_date:null,due_date:null,done_ratio:0,is_private:false,estimated_hours:null,total_estimated_hours:null,spent_hours:0.0,
    total_spent_hours:0.0,created_on:created,updated_on:created,closed_on:null,...extra};
}

export function redmineIssues(updated=created,title='Пересчитать запас') {
  return [
    {...issueRow(101,{assigned_to:picker,category:{id:3,name:'Приёмка'},fixed_version:{id:9,name:'1.0'},status:working,
      subject:title,description:'h2. Шаги\r\n\r\n* Сверить накладные\r\n* Обновить остатки',due_date:'2025-02-01',
      spent_hours:1.5,total_spent_hours:2.0,custom_fields:[{id:4,name:'Severity',value:'High'}],updated_on:updated}),
    attachments:[upload],relations:[{id:1,issue_id:101,issue_to_id:102,relation_type:'blocks',delay:null}],
    journals:[publicNote,privateNote,statusOnly]},
    {...issueRow(102,{tracker:feature,parent:{id:101},subject:'Подготовить стеллаж',description:'**Ячейка** A-17'}),
      relations:[{id:1,issue_id:101,issue_to_id:102,relation_type:'blocks',delay:null}]},
    issueRow(103,{parent:{id:102},subject:'Прикрутить полку',spent_hours:0.5}),
    issueRow(104,{is_private:true,subject:'Закрытая закупка'}),
  ];
}

const timeEntries=[
  {id:41,project,issue:{id:101},user:picker,activity:{id:9,name:'Development'},hours:1.5,comments:'Пересчёт',spent_on:'2025-01-17',
    created_on:created,updated_on:created},
  {id:42,project,issue:{id:103},user:picker,activity:{id:9,name:'Development'},hours:0.5,comments:'',spent_on:'2025-01-17',
    created_on:created,updated_on:created},
];

function listRow(issue:Record<string,unknown>) {
  const {journals:_journals,attachments:_attachments,relations:_relations,...row}=issue;
  return row;
}

type Row=Record<string,unknown> & {id:number;parent?:{id:number}};
// include=children answers the whole subtree, each child with its tracker and subject.
function children(issues:Row[],id:number):unknown[] {
  return issues.filter(issue=>issue.parent?.id===id).map(issue=>{
    const nested=children(issues,issue.id);
    return {id:issue.id,tracker:issue.tracker,subject:issue.subject,...nested.length>0 && {children:nested}};
  });
}

function showRow(issue:Record<string,unknown>,include:string[],issues:Row[]=[]) {
  const row:Record<string,unknown>=listRow(issue);
  if (include.includes('children')) {
    const nested=children(issues,Number(issue.id));
    if (nested.length) row.children=nested;
  }
  for (const key of ['journals','attachments','relations'] as const) {
    const value=issue[key] as unknown[]|undefined;
    if (!include.includes(key)) continue;
    // Journals and attachments are always arrays; relations are omitted when empty.
    if (key==='relations' && !value?.length) continue;
    row[key]=value??[];
  }
  return row;
}

// A rejected value answers 422 with the validation messages.
function json422(res:import('node:http').ServerResponse) {
  res.writeHead(422,{'content-type':'application/json; charset=utf-8'}).end(JSON.stringify({errors:['Subject cannot be blank']}));
}

export async function redmineFixture(t:TestContext) {
  const state={status:200,retryAfter:'17',keys:[] as (string|undefined)[],queries:[] as URLSearchParams[],updated:created,
    admin:false,fieldVisible:true,body:'cargo',deleted:new Set<number>(),extra:[] as Row[],title:'Пересчитать запас',edits:new Map<number,Record<string,unknown>>(),deletedEntries:new Set<number>(),
    writes:[] as {path:string;contentType:string|undefined;body:unknown}[],writeStatus:204,ignoreWrites:false,
    permissions:['view_issues','add_issues','edit_issues','add_issue_notes']};
  const base=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    state.keys.push(req.headers['x-redmine-api-key'] as string|undefined);
    res.setHeader('Date',served);
    if (state.status!==200) {res.writeHead(state.status,{'Retry-After':state.retryAfter}).end();return;}
    if (req.headers['x-redmine-api-key']!=='fixture-key') {res.writeHead(401).end();return;}
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json; charset=utf-8'}).end(JSON.stringify(value));
    const issues=[...redmineIssues(state.updated,state.title),...state.extra].filter(issue=>!state.deleted.has(issue.id))
      .map(issue=>({...issue,...state.edits.get(issue.id)}) as Row);
    const path=url.pathname,query=url.searchParams;
    if (req.method==='PUT') {
      const chunks:Buffer[]=[];
      req.on('data',(chunk:Buffer)=>chunks.push(chunk));
      req.on('end',()=>{
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {issue:Record<string,unknown>};
        state.writes.push({path,contentType:req.headers['content-type'],body});
        if (state.writeStatus===422) return json422(res);
        if (state.writeStatus!==204) {res.writeHead(state.writeStatus,{'Retry-After':state.retryAfter}).end();return;}
        const id=Number(/^\/issues\/(\d+)\.json$/u.exec(path)?.[1]);
        if (!issues.some(issue=>issue.id===id)) {res.writeHead(404).end();return;}
        // Issue#description= stores every line break as CRLF.
        const {description,...rest}=body.issue;
        if (!state.ignoreWrites) state.edits.set(id,{...state.edits.get(id),...rest,
          ...typeof description==='string' && {description:description.replace(/\r?\n/gu,'\r\n')},updated_on:'2025-01-18T15:30:45Z'});
        res.writeHead(204).end();
      });
      return;
    }
    if (path==='/users/current.json') return json({user:{id:5,login:'irina',admin:state.admin,firstname:'Ирина',lastname:'Планова',
      mail:'irina@example.test',created_on:created,updated_on:created,last_login_on:created,passwd_changed_on:null,
      memberships:[{id:1,project,roles:[{id:3,name:'Manager'}]}]}});
    if (path==='/roles/3.json') return json({role:{id:3,name:'Manager',assignable:true,issues_visibility:'default',
      time_entries_visibility:'all',users_visibility:'all',permissions:state.permissions}});
    if (path==='/projects.json') return json({projects:[redmineProject],total_count:1,offset:0,limit:100});
    if (path==='/projects/7.json') return json({project:{...redmineProject,trackers:[bug,feature],
      issue_categories:[{id:3,name:'Приёмка'}],issue_custom_fields:[{id:4,name:'Severity'}]}});
    if (path==='/trackers.json') return json({trackers:[{id:1,name:'Bug',default_status:{id:1,name:'New'},description:null,enabled_standard_fields:[]},
      {id:2,name:'Feature',default_status:{id:1,name:'New'},description:null,enabled_standard_fields:[]}]});
    if (path==='/issue_statuses.json') return json({issue_statuses:[{...fresh,description:null},{...working,description:null},
      {id:5,name:'Closed',is_closed:true,description:null}]});
    if (path==='/custom_fields.json') {
      if (!state.admin) {res.writeHead(403).end();return;}
      return json({custom_fields:[{id:4,name:'Severity',customized_type:'issue',field_format:'list',regexp:'',min_length:null,max_length:null,
        is_required:false,is_for_all:true,is_filter:true,searchable:false,multiple:false,default_value:'',visible:state.fieldVisible,editable:true,
        possible_values:[{value:'High',label:'High'},{value:'Low',label:'Low'}],trackers:[bug,feature],roles:[]}]});
    }
    if (path==='/projects/7/versions.json') return json({versions:[{id:9,project,name:'1.0',description:'',status:'open',due_date:'2025-02-01',
      sharing:'none',wiki_page_title:null,created_on:created,updated_on:created}],total_count:1});
    if (path==='/enumerations/issue_priorities.json') return json({issue_priorities:[{id:2,name:'Normal',is_default:true,active:true}]});
    if (path==='/projects/7/memberships.json') return json({memberships:[
      {id:1,project,user:planner,roles:[{id:3,name:'Manager'}]},{id:2,project,user:picker,roles:[{id:4,name:'Developer'}]},
      {id:3,project,group:{id:12,name:'Кладовщики'},roles:[{id:4,name:'Developer'}]}],total_count:3,offset:0,limit:25});
    if (path==='/users/5.json') return json({user:{id:5,login:'irina',firstname:'Ирина',lastname:'Планова',mail:'irina@example.test',
      created_on:created,updated_on:created,last_login_on:created,passwd_changed_on:null}});
    if (path==='/users/6.json') return json({user:{id:6,login:'petr',firstname:'Пётр',lastname:'Сборщик',
      created_on:created,updated_on:created,last_login_on:null,passwd_changed_on:null}});
    if (path==='/issues.json') {
      state.queries.push(query);
      const ids=query.get('issue_id')??'';
      const limit=Number(query.get('limit')??25);
      if (ids.includes(',') || /^\d+$/u.test(ids)) {
        const wanted=new Set(ids.split(',').map(Number));
        const rows=issues.filter(issue=>wanted.has(issue.id)).map(listRow);
        return json({issues:rows,total_count:rows.length,offset:0,limit});
      }
      const after=Number(/^>=(\d+)$/u.exec(ids)?.[1]??1);
      const since=/^>=(.+)$/u.exec(query.get('updated_on')??'')?.[1];
      const matching=issues.filter(issue=>issue.id>=after && query.get('project_id')==='7' &&
        (!since || Date.parse(String(issue.updated_on))>=Date.parse(since)));
      return json({issues:matching.slice(0,limit).map(listRow),total_count:matching.length,offset:0,limit});
    }
    const show=/^\/issues\/(\d+)\.json$/u.exec(path);
    if (show) {
      const issue=issues.find(row=>row.id===Number(show[1]));
      if (!issue) {res.writeHead(404).end();return;}
      return json({issue:showRow(issue,(query.get('include')??'').split(','),issues)});
    }
    if (path==='/time_entries.json') {
      const issue=Number(query.get('issue_id'));
      const family=issue===101?[101,102,103]:issue===102?[102,103]:[issue];
      const rows=timeEntries.filter(entry=>family.includes(entry.issue.id) && !state.deletedEntries.has(entry.id));
      return json({time_entries:rows,total_count:rows.length,offset:Number(query.get('offset')??0),limit:Number(query.get('limit')??25)});
    }
    const entry=/^\/time_entries\/(\d+)\.json$/u.exec(path);
    if (entry) {
      const row=timeEntries.find(item=>item.id===Number(entry[1]) && !state.deletedEntries.has(item.id));
      if (!row) {res.writeHead(404).end();return;}
      return json({time_entry:row});
    }
    if (path==='/attachments/download/31') {res.writeHead(200,{'content-type':'text/plain','content-length':Buffer.byteLength(state.body)}).end(state.body);return;}
    res.writeHead(404).end();
  });
  return {state,base};
}
