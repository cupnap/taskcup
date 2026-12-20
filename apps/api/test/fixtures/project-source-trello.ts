import type {TestContext} from 'node:test';
import {localSourceServer} from './project-source-jira';

// Response shapes follow https://developer.atlassian.com/cloud/trello/rest/ and its swagger.v3.json:
// Trello returns only the requested fields plus id, nests members, attachments and checklists on request,
// lists comments as commentCard actions newest first, and answers errors with plain text bodies.
export const apiKey='0123456789abcdef0123456789abcdef';
export const token='ATTAfixture0123456789';
export const authorization='OAuth oauth_consumer_key="'+apiKey+'", oauth_token="'+token+'"';
const id=(suffix:string)=>'5f1a2b3c4d5e6f7a8b9c'+suffix;
export const board={id:id('0d1e'),name:'Warehouse Launch Plan',shortLink:'Wl8pLan2'};
export const workspaceId=id('0a01');
export const boardKey='WLP';
export const member={id:id('2001'),fullName:'Polina Stock',username:'polinastock'};
export const lists=[
  {id:id('5001'),name:'To Do',closed:false,pos:16384,idBoard:board.id,subscribed:false,softLimit:null},
  {id:id('5002'),name:'Doing',closed:false,pos:32768,idBoard:board.id,subscribed:false,softLimit:null},
  {id:id('5003'),name:'Done',closed:false,pos:49152,idBoard:board.id,subscribed:false,softLimit:null},
];
export const upload={id:id('4001'),name:'waybill.txt',bytes:5,mimeType:'text/plain',isUpload:true,date:'2025-01-17T11:24:31.123Z',
  idMember:member.id,url:'https://trello.com/1/cards/'+id('1001')+'/attachments/'+id('4001')+'/download/waybill.txt',
  edgeColor:null,pos:16384,previews:[]};
const link={id:id('4002'),name:'Carrier portal',bytes:null,mimeType:'',isUpload:false,date:'2025-01-17T11:25:00.000Z',
  idMember:member.id,url:'https://carrier.example/orders/17',edgeColor:null,pos:32768,previews:[]};
export const fileBytes='cargo';
export const tokenId=id('8001');
type Permission={idModel:string;modelType:string;read:boolean;write:boolean};
export const writePermissions:Permission[]=[{idModel:'*',modelType:'board',read:true,write:true},{idModel:'*',modelType:'organization',read:true,write:true}];
const badges=(comments:number,attachments:number)=>({attachmentsByType:{trello:{board:0,card:0}},location:false,votes:0,viewingMemberVoted:false,
  subscribed:false,fogbugz:'',checkItems:2,checkItemsChecked:1,checkItemsEarliestDue:null,comments,attachments,description:true,due:null,
  dueComplete:false,start:null});

type Card={id:string;idShort:number;name:string;desc:string;closed:boolean;idBoard:string;idList:string;idMembers:string[];
  labels:{id:string;idBoard:string;name:string;color:string|null}[];due:string|null;dateLastActivity:string;badges:ReturnType<typeof badges>;
  members:typeof member[];attachments:(typeof upload|typeof link)[];checklists:unknown[];customFieldItems:FieldItem[]};
// https://developer.atlassian.com/cloud/trello/guides/rest-api/getting-started-with-custom-fields/: every value is a string, a list
// item names its option in idValue, a card lists only the fields it has a value for, and the board lists definitions with options.
type FieldItem={id:string;idCustomField:string;idModel:string;modelType:'card';value?:Record<string,string>|null;idValue?:string|null};
type FieldOption={id:string;idCustomField:string;value:{text:string};color:string;pos:number};
type FieldDefinition={id:string;idModel:string;modelType:'board';fieldGroup:string;name:string;pos:number;type:string;
  display:{cardFront:boolean};options?:FieldOption[]};
export const fieldIds={carrier:id('a001'),weight:id('a002'),pickup:id('a003'),fragile:id('a004'),zone:id('a005')};
export const zoneIds={cold:id('b001'),dry:id('b002')};
const fieldOption=(optionId:string,text:string,pos:number):FieldOption=>({id:optionId,idCustomField:fieldIds.zone,value:{text},color:'none',pos});
const fieldDefinition=(fieldId:string,name:string,type:string,pos:number,options?:FieldOption[]):FieldDefinition=>({id:fieldId,idModel:board.id,
  modelType:'board',fieldGroup:'a18e01ef877d1dba894dfce28e4aee373bd384a458417ab0558d1058825d3d91',name,pos,...options&&{options},type,
  display:{cardFront:true}});
export const fieldDefinitions=()=>[fieldDefinition(fieldIds.carrier,'Перевозчик','text',16384),fieldDefinition(fieldIds.weight,'Вес, кг','number',32768),
  fieldDefinition(fieldIds.pickup,'Забор груза','date',49152),fieldDefinition(fieldIds.fragile,'Хрупкое','checkbox',65536),
  fieldDefinition(fieldIds.zone,'Зона','list',81920,[fieldOption(zoneIds.cold,'Холодная',16384),fieldOption(zoneIds.dry,'Сухая',32768)])];
export const fieldItem=(target:Card,suffix:string,field:string,content:Pick<FieldItem,'value'|'idValue'>):FieldItem=>
  ({id:id(suffix),...content,idCustomField:field,idModel:target.id,modelType:'card'});
export const filledFields=(target:Card)=>[fieldItem(target,'c001',fieldIds.carrier,{value:{text:'Северный путь'}}),
  fieldItem(target,'c002',fieldIds.weight,{value:{number:'42.5'}}),fieldItem(target,'c003',fieldIds.pickup,{value:{date:'2025-01-30T16:00:00.000Z'}}),
  fieldItem(target,'c004',fieldIds.fragile,{value:{checked:'true'}}),fieldItem(target,'c005',fieldIds.zone,{idValue:zoneIds.cold})];
type Comment={id:string;idMemberCreator:string;type:'commentCard'|'copyCommentCard';date:string;appCreator:null;
  data:{text:string;idOriginalCommenter?:string;textData:{emoji:Record<string,never>};card:{id:string;name:string;idShort:number;shortLink:string};board:typeof board;list:{id:string;name:string}};
  memberCreator:typeof member};

export function card(number:number,overrides:Partial<Card>={}):Card {
  return {id:id(String(1000+number)),idShort:number,name:'Поставка '+number,desc:'',closed:false,idBoard:board.id,idList:lists[0]!.id,
    idMembers:[],labels:[],due:null,dateLastActivity:'2025-01-18T15:30:45.000Z',badges:badges(0,0),members:[],attachments:[],checklists:[],customFieldItems:[],...overrides};
}

export function comment(target:Card,suffix:string,text:string,date:string):Comment {
  return {id:id(suffix),idMemberCreator:member.id,type:'commentCard',date,appCreator:null,
    data:{text,textData:{emoji:{}},card:{id:target.id,name:target.name,idShort:target.idShort,shortLink:'c'+target.idShort},board,
      list:{id:target.idList,name:lists.find(l=>l.id===target.idList)!.name}},memberCreator:member};
}

// https://developer.atlassian.com/cloud/trello/guides/rest-api/action-types/: a card copied with its comments carries them as
// copyCommentCard actions, and the card badge counts them with the comments written on the copy.
export function copiedComment(target:Card,suffix:string,text:string,date:string):Comment {
  const row=comment(target,suffix,text,date);
  return {...row,type:'copyCommentCard',data:{...row.data,idOriginalCommenter:member.id}};
}

export function boardCards() {
  const first=card(1,{name:'Пересчитать запас',desc:'**Сверить** накладные\n\n- первая строка',idMembers:[member.id],members:[member],
    labels:[{id:id('6001'),idBoard:board.id,name:'stock',color:'green'},{id:id('6002'),idBoard:board.id,name:'',color:'red'}],
    due:'2025-02-01T09:00:00.000Z',badges:badges(1,2),attachments:[upload,link],
    checklists:[{id:id('7001'),name:'Шаги',idBoard:board.id,idCard:id('1001'),pos:16384,checkItems:[
      {id:id('7101'),name:'Открыть склад',nameData:null,pos:16384,state:'complete',due:null,dueReminder:null,idMember:null,idChecklist:id('7001')},
      {id:id('7102'),name:'Пересчитать паллеты',nameData:null,pos:32768,state:'incomplete',due:null,dueReminder:null,idMember:null,idChecklist:id('7001')},
    ]}]});
  return [first,card(2,{idList:lists[1]!.id}),card(3,{idList:lists[2]!.id}),card(4,{idList:lists[1]!.id,closed:true})];
}

function pick(row:Card,query:URLSearchParams) {
  const fields=(query.get('fields')??'all').split(',');
  const result:Record<string,unknown>={id:row.id};
  for (const [key,value] of Object.entries(row)) if (fields.includes('all') || fields.includes(key)) result[key]=value;
  for (const key of ['members','attachments','checklists','customFieldItems']) delete result[key];
  if (query.get('members')==='true') result.members=row.members.map(m=>({id:m.id,fullName:m.fullName,username:m.username}));
  if (query.get('attachments')==='true') result.attachments=row.attachments;
  if (query.get('checklists')==='all') result.checklists=row.checklists;
  if (query.get('customFieldItems')==='true') result.customFieldItems=row.customFieldItems;
  return result;
}

export async function trelloFixture(t:TestContext) {
  const state={cards:boardCards(),customFields:[] as FieldDefinition[],comments:new Map<string,Comment[]>(),limited:0,limitedPath:/./u,retryAfter:undefined as string|undefined,
    revoked:false,hidden:new Set<string>(),requests:[] as URL[],downloads:0,permissions:writePermissions,memberType:'normal',
    writeDenied:false,writes:[] as {method:string;path:string;body:Record<string,unknown>}[],budget:undefined as number|undefined};
  state.comments.set(state.cards[0]!.id,[comment(state.cards[0]!,'3001','Паллеты *посчитаны*','2025-01-18T10:00:00.000Z')]);
  const origin=await localSourceServer(t,(req,res)=>{
    const url=new URL(req.url!,'http://fixture.invalid');
    state.requests.push(url);
    const text=(status:number,body:string)=>res.writeHead(status,{'content-type':'text/plain; charset=utf-8'}).end(body);
    const json=(value:unknown)=>res.writeHead(200,{'content-type':'application/json; charset=utf-8'}).end(JSON.stringify(value));
    const spent=state.budget!==undefined && state.budget--<=0;
    if (spent || state.limited>0 && state.limitedPath.test(url.pathname)) {
      if (!spent) state.limited--;
      res.writeHead(429,{'content-type':'application/json','x-rate-limit-api-token-interval-ms':'10000','x-rate-limit-api-token-max':'100',
        'x-rate-limit-api-token-remaining':'0',...state.retryAfter&&{'retry-after':state.retryAfter}})
        .end(JSON.stringify({error:'API_TOKEN_LIMIT_EXCEEDED',message:'Rate limit exceeded'}));
      return;
    }
    if (state.revoked || req.headers.authorization!==authorization) return text(401,'invalid token');
    const path=url.pathname.replace(/^\/1/u,'');
    const q=url.searchParams;
    const found=(cardId:string)=>state.cards.find(row=>row.id===cardId);
    let match:RegExpExecArray|null;
    if (path==='/members/me/boards') return json([{id:board.id,name:board.name,shortLink:board.shortLink}]);
    if (path==='/tokens/'+token) return json({id:tokenId,idMember:member.id,permissions:state.permissions});
    if (path==='/boards/'+board.id) {
      const fields=(q.get('fields')??'').split(',');
      return json({id:board.id,...fields.includes('idOrganization')&&{idOrganization:workspaceId},
        ...fields.includes('memberships')&&{memberships:[{id:id('9001'),idMember:member.id,memberType:state.memberType,unconfirmed:false,deactivated:false}]}});
    }
    if (path==='/boards/'+board.id+'/lists') return json(lists.map(({id,name,closed,pos})=>({id,name,closed,pos})));
    if (path==='/boards/'+board.id+'/members') return json([member]);
    if (path==='/boards/'+board.id+'/customFields') return json(state.customFields);
    if (path==='/boards/'+board.id+'/cards') {
      const limit=Number(q.get('limit')??'1000'),before=q.get('before');
      const rows=state.cards.filter(row=>(q.get('filter')==='all' || !row.closed) && (!before || row.id<before))
        .sort((a,b)=>q.get('sort')==='-id'?b.id.localeCompare(a.id):a.id.localeCompare(b.id)).slice(0,limit);
      return json(rows.map(row=>pick(row,q)));
    }
    if ((match=/^\/cards\/([0-9a-f]{24})\/attachments\/([0-9a-f]{24})\/download\/([^/]+)$/u.exec(path))) {
      const row=found(match[1]!);
      const file=row?.attachments.find(a=>a.id===match![2] && a.isUpload);
      if (!row || !file || decodeURIComponent(match[3]!)!==file.name) return text(404,'Not Found');
      state.downloads++;
      return res.writeHead(200,{'content-type':'text/plain','content-length':fileBytes.length}).end(fileBytes);
    }
    if ((match=/^\/cards\/([0-9a-f]{24})\/actions$/u.exec(path))) {
      if (state.hidden.has(match[1]!)) return text(401,'unauthorized card permission requested');
      if (!found(match[1]!)) return text(404,'The requested resource was not found.');
      const before=q.get('before'),limit=Number(q.get('limit')??'50'),types=(q.get('filter')??'commentCard,updateCard:idList').split(',');
      const rows=(state.comments.get(match[1]!)??[]).filter(row=>types.includes(row.type) && (!before || row.id<before)).sort((a,b)=>b.id.localeCompare(a.id)).slice(0,limit);
      return json(rows);
    }
    if ((match=/^\/cards\/([0-9a-f]{24})$/u.exec(path))) {
      if (state.hidden.has(match[1]!)) return text(401,'unauthorized card permission requested');
      const row=found(match[1]!);
      if (req.method==='PUT') {
        if (state.writeDenied) return text(401,'unauthorized permission requested');
        if (!row) return text(404,'The requested resource was not found.');
        let raw='';
        req.on('data',chunk=>{raw+=String(chunk);});
        req.on('end',()=>{
          const body=JSON.parse(raw) as {name?:string;desc?:string;due?:string|null};
          state.writes.push({method:req.method!,path:url.pathname,body});
          Object.assign(row,{...body.name!==undefined&&{name:body.name},...body.desc!==undefined&&{desc:body.desc},
            ...body.due!==undefined&&{due:body.due===null?null:new Date(body.due).toISOString()},dateLastActivity:'2025-01-20T08:00:00.000Z'});
          json(pick(row,new URLSearchParams()));
        });
        return;
      }
      return row?json(pick(row,q)):text(404,'The requested resource was not found.');
    }
    if ((match=/^\/actions\/([0-9a-f]{24})$/u.exec(path))) {
      const action=[...state.comments.values()].flat().find(row=>row.id===match![1]);
      return action?json({id:action.id,type:action.type,data:action.data}):text(404,'The requested resource was not found.');
    }
    text(404,'Cannot GET '+url.pathname);
  });
  const touch=(cardId:string,update:Partial<Card>,at:string)=>{
    const index=state.cards.findIndex(row=>row.id===cardId);
    state.cards[index]={...state.cards[index]!,...update,dateLastActivity:at};
  };
  return {state,origin,touch};
}
