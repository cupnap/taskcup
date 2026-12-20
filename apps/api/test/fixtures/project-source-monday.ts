import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

// Response shapes follow https://developer.monday.com/api-reference/ (API-Version 2026-10): boards, columns (typed settings),
// items_page/next_items_page, column values (StatusValue, PeopleValue, DateValue, TagsValue), updates, assets and users.
export const board={id:'4810000001',name:'Launch plan',type:'board'};
export const subitemBoard='4810000002';
export const boardKey='LP0001';
const accountId=9123;
const dana={id:'51001',name:'Dana Planner',email:'dana@example.test',enabled:true};
export const lee={id:'51002',name:'Lee Writer',email:'lee@example.test',enabled:false};
const created='2025-02-03T09:15:00Z';
const changed='2025-02-04T10:00:00Z';
const statusLabels=[{id:0,label:'Working on it',color:'working_orange',index:0,is_done:false},
  {id:1,label:'Done',color:'done_green',index:1,is_done:true},{id:2,label:'Stuck',color:'stuck_red',index:2,is_done:false}];
const column=(id:string,title:string,type:string,settings:unknown=null)=>({id,title,type,archived:false,settings});
export const columns=[column('name','Name','name'),column('person','Owner','people'),
  column('status','Status','status',{type:'status',labels:statusLabels}),
  column('priority','Priority','status',{type:'status',labels:[{id:7,label:'High',color:'stuck_red',index:0,is_done:false},
    {id:10,label:'Low',color:'sky',index:1,is_done:false}]}),
  column('date4','Due date','date'),column('tags','Tags','tags'),column('text_mkx1','Budget code','text'),
  column('numbers','Estimate','numbers'),column('long_text','Description','long_text'),column('files','Files','file'),
  column('subitems','Subitems','subtasks',{boardIds:[Number(subitemBoard)]})];
// A board with several columns of one type. Label ids start from zero in every status column, so they repeat between columns.
export const choiceColumns=[column('color_stage','Stage','status',{type:'status',labels:[{id:0,label:'Briefing',color:'working_orange',index:0,is_done:false},
    {id:1,label:'Approved',color:'done_green',index:1,is_done:true}]}),
  column('color_impact','Impact','status',{type:'status',labels:[{id:7,label:'Major',color:'stuck_red',index:0,is_done:false}]}),
  column('people_editor','Editor','people'),column('date_live','Go live','date')];
const subColumns=[column('name','Name','name'),column('status','Status','status',{type:'status',labels:statusLabels.slice(0,2)}),
  column('person','Owner','people')];
// https://developer.monday.com/api-reference/docs/working-with-multi-level-boards: "On multi-level boards there is no separate
// subitems board", every item has the same board id, and `subitems` returns all descendants of an item, whatever their depth.
export const multiLevelColumns=[...columns.filter(entry=>entry.type!=='subtasks'),...choiceColumns];
const groups=[{id:'topics',title:'This week',archived:false,deleted:false,position:'65536'}];

const status=(id:string,index:number|null,label:string|null)=>({id,type:'status',text:label,
  value:index===null?null:JSON.stringify({index,post_id:null,changed_at:changed}),index,label,is_done:index===1});
const people=(id:string,ids:string[],text:string)=>({id,type:'people',text,
  value:ids.length?JSON.stringify({changed_at:changed,personsAndTeams:ids.map(person=>({id:Number(person),kind:'person'}))}):null,
  persons_and_teams:ids.map(person=>({id:person,kind:'person'}))});
const plain=(id:string,type:string,text:string,value:unknown)=>({id,type,text,value:JSON.stringify(value)});
const empty=(id:string,type:string)=>({id,type,text:'',value:null});
export const ids={press:'9120000001',venue:'9120000002',draft:'9120000003',quote:'9120000007'};
export const keys={press:boardKey+'-9120000001',venue:boardKey+'-9120000002',draft:boardKey+'-9120000003'};

function sub() {
  return {id:ids.draft,name:'Draft release',state:'active',created_at:created,updated_at:changed,creator:dana,
    group:{id:'topics',title:'Subitems'},column_values:[status('status',1,'Done'),people('person',[lee.id],lee.name)],
    updates:[],assets:[]};
}
const day=(id:string,date:string)=>({id,type:'date',text:date,value:JSON.stringify({date,changed_at:changed}),date,time:null});
// A subitem of a multi-level board and a subitem under it, with values in the columns of the board itself.
type Subitem=Omit<ReturnType<typeof sub>,'column_values'> & {board:{id:string};parent_item:unknown;column_values:unknown[]};
const nested=():Subitem[]=>[
  {...sub(),board:{id:board.id},parent_item:{id:ids.press,board:{id:board.id},parent_item:null},column_values:[status('status',1,'Done'),
    status('priority',10,'Low'),people('person',[lee.id],lee.name),day('date4','2025-02-10'),plain('text_mkx1','text','MK-8','MK-8'),
    status('color_stage',0,'Briefing'),day('date_live','2025-02-28')]},
  {...sub(),id:ids.quote,name:'Collect partner quotes',board:{id:board.id},
    parent_item:{id:ids.draft,board:{id:board.id},parent_item:{id:ids.press,parent_item:null}},
    column_values:[status('status',0,'Working on it'),day('date4','2025-02-07'),day('date_live','2025-02-27')]}];
function press(state:FixtureState) {
  return {id:ids.press,name:state.pressName,state:'active',created_at:created,updated_at:changed,creator:dana,
    group:{id:'topics',title:'This week'},column_values:[
      people('person',[dana.id,lee.id],'Dana Planner, Lee Writer'),status('status',0,'Working on it'),status('priority',7,'High'),
      {id:'date4',type:'date',text:state.pressDue??'',value:state.pressDue===null?null:JSON.stringify({date:state.pressDue,changed_at:changed}),
        date:state.pressDue,time:null},
      {id:'tags',type:'tags',text:state.pressTags.join(', '),value:JSON.stringify({tag_ids:state.pressTags.map((_,index)=>301+index)}),
        tags:state.pressTags.map((name,index)=>({id:String(301+index),name}))},
      plain('text_mkx1','text','MK-7','MK-7'),plain('numbers','numbers','5','5'),
      state.pressText===null?{id:'long_text',type:'long_text',text:'',value:null}
        :plain('long_text','long_text',state.pressText,{text:state.pressText,changed_at:changed}),
      ...state.columns.some(entry=>entry.id==='color_stage')?[status('color_stage',1,'Approved'),status('color_impact',7,'Major'),
        people('people_editor',[lee.id],lee.name),{id:'date_live',type:'date',text:state.pressLive,
          value:JSON.stringify({date:state.pressLive,changed_at:changed}),date:state.pressLive,time:null}]:[],
      plain('files','file','',{files:[]}),plain('subitems','subtasks','Draft release',{linkedPulseIds:[{linkedPulseId:Number(ids.draft)}]})].filter(value=>!state.closedValues?.has(value.id)),
    updates:state.updates.map(({id,updated_at})=>({id,updated_at})),assets:[{id:'880001'}]};
}
function venue(state:FixtureState) {
  return {id:ids.venue,name:state.venueName,state:'active',created_at:created,updated_at:state.venueUpdated,creator:dana,
    group:{id:'topics',title:'This week'},column_values:[people('person',[],''),status('status',2,'Stuck'),status('priority',null,null),
      empty('date4','date'),{...empty('tags','tags'),tags:[]},empty('text_mkx1','text'),empty('numbers','numbers'),empty('long_text','long_text'),
      ...state.columns.some(entry=>entry.id==='color_stage')?[status('color_stage',null,null),status('color_impact',null,null),
        people('people_editor',[],''),empty('date_live','date')]:[]],
    updates:[],assets:[]};
}

// https://developer.monday.com/api-reference/docs/working-with-multi-level-boards#rollup-columns: a column with rollup is left out
// unless the query names the capability, and its status is a BatteryValue on every item, also on one without subitems.
function rolledUp(state:FixtureState,query:string,item:string,values:readonly unknown[]) {
  return (values as {id:string;type:string;index?:number|null}[]).flatMap(value=>{
    if (!state.rollup?.has(value.id)) return [value];
    if (!query.includes('column_values(capabilities: [CALCULATED])')) return [];
    if (value.type!=='status') return [value];
    const {index,...rest}=value;
    return [{...rest,text:null,value:null,label:undefined,is_done:undefined,
      battery_value:item===ids.press && state.childStatuses?state.childStatuses:index==null?[]:[{key:String(index),count:1}]}];
  });
}

type WriteReply={status:number;body:unknown;headers?:Record<string,string>};
type FixtureState={status:number;retryAfter?:string;errors?:unknown[];venueName:string;venueUpdated:string;cdnAuthorization:(string|undefined)[];
  pressName:string;pressTags:string[];pressText:string|null;pressDue:string|null;viewOnly:boolean;permissions:string;columns:typeof columns;pressLive:string;writeReply?:WriteReply;
  extraItems?:unknown[];extraSubitems?:unknown[];subitems:'own-board'|'closed-board'|'multi-level';
  // Columns the board lists, while the items come without their values.
  closedValues?:Set<string>;
  // Columns with rollup, and the statuses of the subitems the first item sums up.
  rollup?:Set<string>;childStatuses?:{key:string;count:number}[];
  // The plan of the account, and its daily call limit where the token may ask for it.
  tier:string|null;callLimit?:number;metadataFailures?:Set<string>;secondBoard?:string;
  writes:{board:unknown;item:unknown;values:unknown}[];
  operations:string[];updates:{id:string;body:string;text_body:string;created_at:string;updated_at:string;creator:typeof dana;replies:unknown[]}[]};

export async function mondayFixture(t:TestContext) {
  const state:FixtureState={status:200,venueName:'Book venue',venueUpdated:changed,cdnAuthorization:[],operations:[],tier:'enterprise',callLimit:25_000,
    pressName:'Prepare press kit',pressTags:['launch','press'],pressText:'Collect logos and quotes',pressDue:'2025-02-14',viewOnly:false,permissions:'everyone',writes:[],columns,pressLive:'2025-03-03',subitems:'own-board',
    updates:[{id:'770001',body:'<p>Logo pack is <strong>ready</strong></p><ul><li>SVG</li><li>PNG</li></ul>',text_body:'Logo pack is ready SVG PNG',
      created_at:created,updated_at:created,creator:lee,
      replies:[{id:'770002',body:'<p>Thanks!</p>',text_body:'Thanks!',created_at:changed,updated_at:changed,creator:dana}]}]};
  const cdn=await localSourceServer(t,(req,res)=>{
    state.cdnAuthorization.push(req.headers.authorization);
    res.writeHead(200,{'content-type':'image/png','content-length':5}).end('press');
  });
  const base=await localSourceServer(t,(req,res)=>{
    const chunks:Buffer[]=[];
    req.on('data',(chunk:Buffer)=>chunks.push(chunk));
    req.on('end',()=>{
      const json=(status:number,value:unknown,headers:Record<string,string>={})=>
        res.writeHead(status,{'content-type':'application/json',...headers}).end(JSON.stringify(value));
      if (req.method!=='POST' || req.url!=='/v2' || req.headers['api-version']!=='2026-10') return json(400,{errors:[{message:'Bad request'}]});
      if (req.headers.authorization!=='monday-fixture') return json(401,{errors:[{message:'Not Authenticated',extensions:{code:'Unauthorized',status_code:401}}]});
      const {query,variables}=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {query:string;variables:Record<string,unknown>};
      const operation=/(?:query|mutation) (\w+)/u.exec(query)?.[1]??'';
      state.operations.push(operation);
      if (state.metadataFailures?.has(operation)) return json(state.retryAfter?503:502,{},state.retryAfter?{'retry-after':state.retryAfter}:{});
      if (state.status!==200) return json(state.status,{errors:state.errors??[],account_id:accountId},state.retryAfter?{'retry-after':state.retryAfter}:{});
      if (state.errors) return json(200,{data:null,errors:state.errors,account_id:accountId});
      const data=(value:unknown)=>json(200,{data:value,account_id:accountId});
      const requested=(variables.ids??variables.board) as string[]|undefined;
      const children:Subitem[]=state.subitems==='multi-level'?nested():[{...sub(),board:{id:subitemBoard},parent_item:{id:ids.press,board:{id:board.id},parent_item:null}}];
      const items=[press(state),venue(state),...children];
      const shown=<T extends {id:string;column_values:readonly unknown[]}>(row:T)=>({...row,column_values:rolledUp(state,query,row.id,row.column_values)});
      switch (operation) {
        case 'TaskcupBoards':return data({boards:variables.page===1?[board,{id:subitemBoard,name:'Subitems of Launch plan',type:'sub_items_board'}]:[]});
        case 'TaskcupBoard':
          if (state.secondBoard && requested?.[0]===state.secondBoard) return data({boards:[{id:state.secondBoard,columns,groups,hierarchy_type:'classic'}]});
          if (requested?.[0]===board.id) return data({boards:[{id:board.id,columns:state.columns,groups,
            ...query.includes('hierarchy_type')&&{hierarchy_type:state.subitems==='multi-level'?'multi_level':'classic'}}]});
          if (requested?.[0]===subitemBoard && state.subitems==='own-board') return data({boards:[{id:subitemBoard,columns:subColumns}]});
          return json(200,{data:null,errors:[{message:'Board not found',extensions:{code:'InvalidBoardIdException',status_code:200}}],account_id:accountId});
        case 'TaskcupItems':
          if (state.secondBoard && requested?.[0]===state.secondBoard) return data({boards:[{items_page:{cursor:null,
            items:[{...venue(state),id:'9120000087',name:'Schedule delivery',subitems:[]}]}}]});
          if (!query.includes('order_by: [{column_id: "__creation_log__", direction: asc}]')) return json(200,{data:null,
            errors:[{message:'Items must be read in creation order',extensions:{code:'FixtureOrder',status_code:200}}],account_id:accountId});
          return data({boards:[{items_page:{cursor:'MSw0ODEwMDAwMDAxLGxhdW5jaA',items:[{...shown(press(state)),
            subitems:[...children.map(shown).map(({board:_board,parent_item,...row})=>({...row,...query.includes('subitems { parent_item')&&{parent_item}})),...state.extraSubitems??[]]},
            ...state.extraItems??[]]}}]});
        case 'TaskcupMoreItems':
          if (variables.cursor!=='MSw0ODEwMDAwMDAxLGxhdW5jaA') return json(200,{data:null,errors:[{message:'CursorExpiredError: cursor has expired',
            extensions:{code:'CursorExpiredError',status_code:200}}],account_id:accountId});
          return data({next_items_page:{cursor:null,items:[{...shown(venue(state)),subitems:[]}]}});
        case 'TaskcupUsers':return data({users:[dana,lee].filter(user=>requested?.includes(user.id))});
        case 'TaskcupSubscribers':return data({boards:[{subscribers:[dana,lee]}]});
        case 'TaskcupItem':{
          const found=items.find(row=>row.id===requested?.[0]);
          return data({items:found?[{board:{id:board.id},parent_item:null,...shown(found)}]:[]});
        }
        case 'TaskcupUpdates':{
          const owner=items.find(row=>row.id===requested?.[0]);
          const page=Number(variables.page),limit=Number(variables.limit);
          const updates=owner?.id===ids.press?state.updates.slice((page-1)*limit,page*limit):[];
          return data({items:owner?[{id:owner.id,state:'active',board:{id:board.id},parent_item:null,...owner.id===ids.draft&&{
            board:{id:subitemBoard},parent_item:{board:{id:board.id}}},updates}]:[]});
        }
        case 'TaskcupAssets':{
          const owner=items.find(row=>row.id===requested?.[0]);
          const file={id:'880001',name:'logo.png',file_extension:'.png',file_size:5,created_at:created,uploaded_by:dana,
            ...query.includes('public_url') && {public_url:cdn+'/resources/880001/logo.png'}};
          return data({items:owner?[{id:owner.id,state:'active',board:{id:board.id},parent_item:null,assets:owner.id===ids.press?[file]:[]}]:[]});
        }
        case 'TaskcupAccount':return data({account:{id:String(accountId),tier:state.tier,plan:state.tier?{tier:state.tier}:null}});
        case 'TaskcupCallLimit':return state.callLimit===undefined?json(200,{data:{platform_api:null},errors:[{message:'User unauthorized to perform action',
          path:['platform_api'],extensions:{code:'UserUnauthorizedException',status_code:200}}],account_id:accountId}):
          data({platform_api:{daily_limit:{base:state.callLimit,total:state.callLimit}}});
        case 'TaskcupWriteAccess':return data({me:{id:dana.id,is_view_only:state.viewOnly},
          boards:requested?.[0]===board.id?[{permissions:state.permissions,owners:[{id:lee.id}]}]:[]});
        case 'TaskcupWriteTarget':{
          const found=items.find(row=>row.id===requested?.[0]);
          return data({items:found?[{id:found.id,state:found.state,board:{id:board.id},parent_item:null,
            ...'parent_item' in found && {board:found.board,parent_item:found.parent_item},
            ...query.includes('column_values(')&&{column_values:(variables.columns as string[]).map(id=>({id,is_leaf:found.id!==ids.press,
              column:{capabilities:state.rollup?.has(id)?{calculated:{function:'MAX'}}:null}}))}}]:[]});
        }
        case 'TaskcupWriteItem':{
          state.writes.push({board:variables.board,item:variables.item,values:variables.values});
          if (state.writeReply) return json(state.writeReply.status,state.writeReply.body,state.writeReply.headers);
          const values=JSON.parse(String(variables.values)) as Record<string,unknown>;
          // reference/long-text: "The column accepts up to 2,000 characters."
          const overlong=((values.long_text as {text?:string}|null|undefined)?.text??'').length>2000;
          if (overlong || variables.item!==ids.press || variables.board!==board.id) return json(200,{data:null,errors:[{message:'Column value is invalid',
            extensions:{code:'ColumnValueException',status_code:200}}],account_id:accountId});
          if (typeof values.name==='string') state.pressName=values.name;
          if ('long_text' in values) state.pressText=(values.long_text as {text:string}|null)?.text??null;
          if ('date4' in values) state.pressDue=(values.date4 as {date:string}|null)?.date??null;
          if ('date_live' in values) state.pressLive=(values.date_live as {date:string}|null)?.date??'';
          return data({change_multiple_column_values:{id:ids.press}});
        }
        default:return json(200,{data:null,errors:[{message:'Unknown operation '+operation}],account_id:accountId});
      }
    });
  });
  return {base,state,cdn};
}
