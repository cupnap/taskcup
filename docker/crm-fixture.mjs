import {createServer} from 'node:https';
import {readFileSync} from 'node:fs';

const records=new Map();
const readGates=new Map();
const readBody=async request=>{
  const chunks=[];
  for await(const chunk of request) chunks.push(chunk);
  const text=Buffer.concat(chunks).toString('utf8');
  return text&&request.headers['content-type']?.startsWith('application/json')
    ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text));
};
const json=(response,status,data)=>{
  response.writeHead(status,{'content-type':'application/json'});
  response.end(status===204?undefined:JSON.stringify(data||{}));
};

createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},async (request,response)=>{
  try {
    const url=new URL(request.url,'https://crm-fixture');
    const path=url.pathname;
    const method=request.method;
    const data=await readBody(request);
    if (path.startsWith('/fixture/')) {
      const id=path.slice('/fixture/'.length);
      if (method==='PUT') records.set(id,{...data,statuses:[],comments:[],writes:0,tokens:0,reads:0,recoveryCursors:[],
        refreshToken:'refresh-token-for-fixture'});
      if (method==='PATCH') {
        Object.assign(records.get(id),data);
        if (data.holdRead===false) readGates.get(id)?.();
      }
      return json(response,200,records.get(id));
    }
    if (['/services/oauth2/token','/oauth/tokens','/oauth_token.do','/oauth/2026-03/token'].includes(path)) {
      const record=records.get(data.client_id);
      const hubspot=path==='/oauth/2026-03/token';
      if (record?.grantRevoked) return json(response,400,{error:'invalid_grant',error_description:'Token has been expired or revoked.'});
      const expected=hubspot?'refresh_token':'client_credentials';
      if (!record||data.client_secret!=='oauth-client-secret-for-fixture'||data.grant_type!==expected||
        (hubspot&&data.refresh_token!==record.refreshToken))
        return json(response,401,{error:'provider-private-value'});
      record.tokens++;
      if (hubspot) record.refreshToken='rotated-refresh-token-'+record.tokens;
      return json(response,200,{access_token:record.token,token_type:'bearer',expires_in:3600,
        instance_url:'https://untrusted.example.test',...(hubspot&&{hub_id:99999,refresh_token:record.refreshToken})});
    }
    const record=[...records.values()].find(item=>request.headers.authorization==='Bearer '+item.token);
    if (!record||record.denied) return json(response,401,{error:'provider-private-value'});
    const {id,provider}=record;
    if (record.down) return json(response,502,{error:'provider-private-value'});
    if (record.rateLimited>0) {
      record.rateLimited--;
      response.writeHead(429,{'content-type':'application/json','retry-after':record.retryAfter??'1'});
      return response.end(JSON.stringify({error:'Too Many Requests'}));
    }
    if (record.quotaExceeded) return json(response,403,[{errorCode:'REQUEST_LIMIT_EXCEEDED',message:'TotalRequests Limit exceeded.'}]);
    if (record.forbidden) return json(response,403,{error:'Forbidden',description:'You do not have access to this record'});
    if (method==='GET') {
      record.reads++;
      if (record.holdRead) {
        await new Promise(resolve=>{
          const timer=setTimeout(resolve,5000);
          readGates.set(id,()=>{
            clearTimeout(timer);
            resolve();
          });
        });
        readGates.delete(id);
      }
    }
    const reply=(body)=>json(response,200,body);
    const journal=[...record.adjacentNotes??[],...record.comments];
    const recover=(cursor)=>{
      if (record.dropped) record.recoveryCursors.push(cursor);
    };
    const write=(status,comment)=>{
      if (status!==undefined) record.statuses.push(status);
      if (comment!==undefined) record.comments.push(comment);
      record.writes++;
      if (comment!==undefined&&record.dropFirstComment&&record.comments.length===1&&!record.dropped) {
        record.dropped=true;
        json(response,503,{error:'provider-private-value'});
        return false;
      }
      return true;
    };
    if (provider==='salesforce') {
      if (path==='/services/data/v61.0/sobjects/Case/'+id) {
        if (method==='GET') return reply({attributes:{type:'Case'},Id:id,Subject:record.title,Description:record.description,Status:'New'});
        if (method==='PATCH'&&write(data.Status)) return json(response,204);
      }
      if (path==='/services/data/v61.0/sobjects/CaseComment'&&method==='POST'&&data.ParentId===id&&data.IsPublished===false) {
        if (typeof data.CommentBody!=='string'||Buffer.byteLength(data.CommentBody)>4000) return json(response,400,{error:'comment too long'});
        if (write(undefined,data.CommentBody)) return json(response,201,{id:'00aRM000001Qaf3YAC',success:true,errors:[]});
        return;
      }
      const page=(start)=>{
        recover(start);
        const rows=journal.slice(start,start+2);
        const done=start+2>=journal.length;
        return reply({totalSize:journal.length,done,records:rows.map(CommentBody=>({CommentBody})),
          ...(!done&&{nextRecordsUrl:'/services/data/v61.0/query/01gRM000000Qaf3YAC-'+(start+2)})});
      };
      if (path==='/services/data/v61.0/query'&&url.searchParams.get('q')?.includes("ParentId = '"+id+"'")) return page(0);
      if (path.startsWith('/services/data/v61.0/query/01gRM000000Qaf3YAC-')) return page(Number(path.split('-').at(-1)));
    }
    if (provider==='zendesk') {
      if (path==='/api/v2/tickets/'+id+'.json') {
        if (method==='GET') return reply({ticket:{id:Number(id),subject:record.title,description:record.description,status:'open',updated_at:'2009-07-20T22:55:29Z'}});
        if (method==='PUT'&&(data.ticket.comment===undefined||data.ticket.comment.public===false)) {
          if (write(data.ticket.status,data.ticket.comment?.body)) return reply({ticket:{id:Number(id),status:data.ticket.status??'open'}});
          return;
        }
      }
      if (path==='/api/v2/tickets/'+id+'/comments.json') {
        const start=Number(url.searchParams.get('page[after]')??0);
        recover(start);
        const rows=journal.slice(start,start+2);
        const more=start+2<journal.length;
        return reply({comments:rows.map((body,index)=>({id:start+index+1274,body,public:false,
          ...((start+index)%2===1&&{plain_body:body})})),meta:{has_more:more,after_cursor:more?String(start+2):null}});
      }
    }
    if (provider==='hubspot') {
      const ticket='/crm/v3/objects/tickets/'+id;
      if (path===ticket) {
        if (method==='GET') return reply({id,properties:{subject:record.title,content:record.description,hs_pipeline:'0',hs_pipeline_stage:'1'},
          createdAt:'2019-10-30T03:30:17.883Z',updatedAt:'2019-12-07T16:50:06.678Z',archived:false});
        if (method==='PATCH'&&write(data.properties.hs_pipeline_stage)) return reply({id,properties:data.properties});
      }
      if (path===ticket+'/associations/notes') {
        const start=Number(url.searchParams.get('after')??0);
        recover(start);
        const rows=journal.slice(start,start+2).map((_,i)=>({id:String(start+i+801),type:'ticket_to_note'}));
        return reply({results:rows,...(start+2<journal.length&&{paging:{next:{after:String(start+2)}}})});
      }
      if (path==='/crm/v3/objects/notes/batch/read')
        return reply({status:'COMPLETE',results:data.inputs.map(({id:noteId})=>({id:noteId,properties:{hs_note_body:journal[Number(noteId)-801]}}))});
      if (path==='/crm/v3/objects/notes'&&method==='POST'&&data.associations?.[0]?.to?.id===id&&
        data.associations[0].types?.[0]?.associationTypeId===228&&typeof data.properties.hs_timestamp==='string') {
        if (write(undefined,data.properties.hs_note_body)) return json(response,201,{id:'801',properties:data.properties});
        return;
      }
    }
    if (provider==='servicenow') {
      if (path==='/api/now/table/incident/'+id) {
        if (method==='GET') return reply({result:{sys_id:id,short_description:record.title,description:record.description,state:'1'}});
        if (method==='PATCH') {
          if (write(data.state,data.work_notes)) return reply({result:{sys_id:id}});
          return;
        }
      }
      if (path==='/api/now/table/sys_journal_field'&&url.searchParams.get('sysparm_query')?.includes('element_id='+id)) {
        const marker=url.searchParams.get('sysparm_query').split('^valueLIKE')[1];
        return reply({result:journal.filter(value=>marker&&value.includes(marker)).slice(0,1).map(value=>({value}))});
      }
    }
    return json(response,404,{error:'provider-private-value'});
  } catch {
    return json(response,400,{error:'fixture contract'});
  }
}).listen(9443,'0.0.0.0');
