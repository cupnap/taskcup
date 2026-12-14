import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {setTimeout as delay} from 'node:timers/promises';

const origin='https://peer-fixture:9443';
const cloudId='a47bb7a0-d123-4d01-8943-1de63564d30a';
const taskcupId='63644c38-1f91-4c1c-a198-7a0072b145cf';
const taskcupPriority='f90200a0-74fc-4c69-9bce-9f9ebea712b5';
const jiraId='10090';
const statuses=['2f3ac000-c331-4f09-93c3-2a6389061f20','2f3ac000-c331-4f09-93c3-2a6389061f21','2f3ac000-c331-4f09-93c3-2a6389061f22'];
const jiraStatuses=['10000','10001','10002'];
const token='peer-review-secret';
const authCode='fixture-authorization-code';
const authToken='fixture-authorized-access';
const refresh='fixture-refresh-token';
const rotatedRefresh='fixture-rotated-token';
const bodyValue=text=>({type:'doc',version:1,content:text.split('\n').map(line=>({
  type:'paragraph',content:line?[{type:'text',text:line}]:[],
}))});
const inlineText=node=>node.text??node.content?.map(inlineText).join('')??'';
const bodyText=doc=>doc.content.map(inlineText).join('\n');
let clockSkewMs=0;
let proxyClockSkewMs=0;
const date=()=>new Date(Date.now()+clockSkewMs).toISOString();
const jiraDate=value=>value.replace(/Z$/,'+0000');

let state;
let writes=0;
let counter=10_000;
let authorization;

function reset({provider,remoteKey,title,reporterName,neighbors=[],omitSecurity=false,projectId='097a8a65-a256-41ed-993a-3e9897ec0810'}) {
  state={provider,remoteKey,exists:true,revoked:false,failures:new Set(),title,description:null,labels:[],duedate:null,
    status:(provider==='taskcup'?statuses:jiraStatuses)[0],priority:provider==='taskcup'?taskcupPriority:'3',
    updated:'2024-11-28T02:53:00.000Z',descriptionVersion:1,comments:[],files:[],receipts:new Map(),
    omitSecurity,fieldVersions:{},fieldOrders:undefined,changelog:[],commentReads:0,attachmentReads:0,commentRevision:0,attachmentRevision:0,fields:{},worklogs:[],
    changeReads:0,changeRevision:0,links:[],reporterName,neighbors,projectId};
  writes=0;
  authorization=undefined;
}

function record() {
  if (state.provider==='taskcup') return {id:taskcupId,key:state.remoteKey,projectId:state.projectId,
    title:state.title,description:state.description??'',descriptionVersion:state.descriptionVersion,statusId:state.status,
    updatedAt:state.updated,dueDate:state.duedate,priorityId:state.priority,labels:state.labels,
    fieldVersions:state.fieldVersions,mapped:state.fields,reporterName:state.reporterName,
    itemVersions:{comment:String(state.commentRevision),attachment:String(state.attachmentRevision)}};
  const cloud=state.provider==='jira-cloud';
  const projectKey=state.remoteKey.replace(/-[0-9]+$/u,'');
  return {id:jiraId,key:state.remoteKey,fields:{summary:state.title,
    project:{id:String(10_000+[...projectKey].reduce((sum,letter)=>sum+letter.charCodeAt(0),0)),key:projectKey},
    description:state.description===null || !cloud ? state.description : state.adfDescription??bodyValue(state.description),
    labels:state.labels,duedate:state.duedate,priority:{id:state.priority,name:'Medium'},status:{id:state.status,name:'In Progress'},
    updated:jiraDate(state.updated),...(!state.omitSecurity&&{security:state.security??null}),
    attachment:state.files.map(file=>fileMetadata(file,true)),issuelinks:state.links,...state.fields}};
}

function neighborRecord({id,key,title,description}) {
  const issuelinks=state.links.flatMap(link=>{
    const thisIssue={id:jiraId,key:state.remoteKey};
    if (link.outwardIssue?.id===id) return [{id:link.id,type:link.type,inwardIssue:thisIssue}];
    if (link.inwardIssue?.id===id) return [{id:link.id,type:link.type,outwardIssue:thisIssue}];
    return [];
  });
  const projectKey=key.replace(/-[0-9]+$/u,'');
  return {id,key,fields:{summary:title,description:description?bodyValue(description):null,
    project:{id:String(10_000+[...projectKey].reduce((sum,letter)=>sum+letter.charCodeAt(0),0)),key:projectKey},
    labels:[],duedate:null,priority:{id:'3',name:'Medium'},status:{id:jiraStatuses[0],name:'To Do'},
    updated:jiraDate(state.updated),security:null,issuelinks}};
}

function createComment(body,marker,restricted=false,author) {
  const id=state.provider==='taskcup'?randomUUID():String(++counter);
  const comment={id,body,marker,restricted,author,created:date(),updated:date(),version:1};
  state.comments.push(comment);
  state.commentRevision++;
  return comment;
}

function commentMetadata(comment) {
  const {id,body,created,updated,version,marker,restricted,author,source}=comment;
  if (state.provider==='taskcup') return {id,body,createdAt:created,editedAt:version===1?null:updated,version,author,source};
  return {id,author,body:state.provider==='jira-cloud'?bodyValue(body):body,created:jiraDate(created),updated:jiraDate(updated),
    visibility:restricted?{type:'role',value:'Administrators'}:undefined,
    properties:marker?[{key:'taskcup.peer-sync',value:{requestId:marker}}]:[]};
}

function addFile(name,buffer) {
  const id=state.provider==='taskcup'?randomUUID():String(++counter);
  const file={id,name,buffer};
  state.files.push(file);
  state.attachmentRevision++;
  return file;
}

function fileMetadata({id,name,buffer},numericId=false) {
  if (state.provider==='taskcup') return {id,name,size:buffer.length};
  return {id:numericId?Number(id):id,filename:name,size:buffer.length,mimeType:'text/plain',
    content:origin+'/secure/attachment/'+id+'/'+encodeURIComponent(name)};
}

function multipart(contentType,bytes) {
  assert.match(contentType,/^multipart\/form-data; boundary=/);
  const separator=bytes.indexOf('\r\n\r\n');
  const headers=bytes.subarray(0,separator).toString('utf8');
  assert.match(headers,/name="file"/);
  const name=headers.match(/filename="([^"]+)"/)?.[1];
  assert.ok(name);
  const boundary=contentType.split('boundary=')[1];
  const suffix=Buffer.from('\r\n--'+boundary+'--\r\n');
  assert.deepEqual(bytes.subarray(-suffix.length),suffix);
  return {name,buffer:bytes.subarray(separator+4,-suffix.length)};
}

function editRecord(data) {
  for (const [key,value] of Object.entries(data)) {
    if (key==='title'||key==='summary') state.title=value;
    if (key==='description') {
      state.description=value===null || typeof value==='string'?value:bodyText(value);
      state.adfDescription=value!==null && typeof value==='object'?value:undefined;
      state.descriptionVersion++;
    }
    if (key==='label'||key==='labels') state.labels=value;
    if (key==='dueDate'||key==='duedate') state.duedate=value;
    if (key==='priorityId'||key==='priority') state.priority=typeof value==='string'?value:value.id;
    if (key==='statusId'||key==='status') state.status=value;
    if (/^(?:issuetype|assignee|reporter|parent|components|fixVersions|versions|environment|resolution|customfield_[0-9]+)$/u.test(key)) state.fields[key]=value;
  }
  state.updated=date();
}

function recordFieldChanges(data) {
  const fieldNames={title:'title',summary:'title',description:'description',labels:'labels',dueDate:'dueDate',duedate:'dueDate',
    priority:'priority',priorityId:'priority',status:'status',statusId:'status'};
  const jiraNames={title:'summary',dueDate:'duedate'};
  const changes=Object.keys(data).flatMap(key=>{
    const field=fieldNames[key]??(/^(?:issuetype|assignee|parent|components|fixVersions|versions|environment|resolution|customfield_[0-9]+)$/u.test(key)?key:null);
    if (!field) return [];
    state.fieldVersions[field]=Date.parse(state.updated);
    const fieldId=jiraNames[field]??field;
    return [{field:fieldId,fieldId}];
  });
  if (state.provider!=='taskcup' && changes.length)
    state.changelog.push({id:String(++counter),created:jiraDate(state.updated),items:changes});
}

function fixture(method,path,data) {
  if (method==='PUT') {
    if (path==='/fixture/reset') {
      reset(data);
      clockSkewMs=data.clockSkewMs??0;
      proxyClockSkewMs=data.proxyClockSkewMs===undefined?clockSkewMs:data.proxyClockSkewMs;
    }
    if (path==='/fixture/edit') {
      editRecord(data);
      state.changeRevision++;
      if (data.updated) state.updated=data.updated;
      recordFieldChanges(data);
      if (data.alias) state.alias=data.alias;
      if ('security' in data) {
        state.security=data.security;
        state.omitSecurity=false;
      }
      if (data.fieldVersions) state.fieldVersions=data.fieldVersions;
      if (data.fieldOrders) state.fieldOrders=data.fieldOrders;
      if (data.changelog) state.changelog=data.changelog;
      if (data.issuelinks) state.links=data.issuelinks;
      if (data.comment) createComment(data.comment,undefined,false,data.commentAuthor);
      if (data.restrictedComment) createComment(data.restrictedComment,undefined,true);
      if (data.attachment) addFile(data.attachment,Buffer.from(data.content));
      for (const entry of data.worklogs??[]) state.worklogs.push({
        ...entry,id:String(++counter),comment:state.provider==='jira-cloud'?bodyValue(entry.comment):entry.comment,
        updated:jiraDate(date()),created:jiraDate(date()),
      });
    }
    if (path==='/fixture/remove') state.exists=false;
    if (path==='/fixture/revoke') state.revoked=data.revoked;
    if (path==='/fixture/fail') state.failures=new Set(data.kinds);
    if (path==='/fixture/authorize') authorization=data;
    if (path==='/fixture/release-refresh') authorization?.releaseRefresh?.();
  }
  return {title:state.title,description:state.description,status:state.status,comments:state.comments.filter(c=>!c.restricted).map(c=>c.body),
    commentIds:state.comments.filter(c=>!c.restricted).map(c=>c.id),
    attachments:state.files.map(file=>file.name),writes,refresh:authorization?.refreshed??false,waiting:state.waiting??false,
    refreshWaiting:Boolean(authorization?.releaseRefresh),commentReads:state.commentReads,attachmentReads:state.attachmentReads,
    fields:state.fields,worklogs:state.worklogs,changeReads:state.changeReads,links:state.links};
}

async function readOAuth(method,path,request,url,json,content) {
  if (path==='/oauth/token/accessible-resources') {
    assert.equal(request.headers.authorization,'Bearer '+authToken);
    return [{id:cloudId,url:origin,name:'Площадка Jira Cloud',scopes:['read:jira-work','write:jira-work']}];
  }
  const cloud=path==='/oauth/token';
  assert.equal(method,'POST');
  const input=cloud?json():Object.fromEntries(new URLSearchParams(content.toString('utf8')));
  assert.equal(input.client_id,'fixture-oauth-app');
  assert.equal(input.client_secret,'fixture-application-secret');
  assert.equal(url.search,'');
  if (input.grant_type==='authorization_code') {
    assert.equal(input.code,authCode);
    assert.equal(input.redirect_uri,authorization.redirectUri);
    if (!cloud) assert.equal(createHash('sha256').update(input.code_verifier).digest('base64url'),authorization.challenge);
  } else {
    assert.equal(input.grant_type,'refresh_token');
    assert.equal(input.refresh_token,authorization.refreshed?rotatedRefresh:refresh);
    if (authorization.holdRefresh) {
      await new Promise(resolve=>{authorization.releaseRefresh=resolve;});
      authorization.releaseRefresh=undefined;
    }
    authorization.refreshed=true;
  }
  return {access_token:authToken,refresh_token:authorization.refreshed?rotatedRefresh:refresh,
    token_type:'Bearer',expires_in:authorization.refreshed?3600:10};
}

const server=createServer({key:readFileSync('/certs/server.key'),cert:readFileSync('/certs/server.pem')},async (request,reply)=>{
  try {
    const {method}=request;
    const url=new URL(request.url,origin);
    const {pathname}=url;
    const chunks=[];
    for await (const chunk of request) chunks.push(chunk);
    const content=Buffer.concat(chunks);
    const json=()=>content.length ? JSON.parse(content.toString('utf8')) : null;
    if (proxyClockSkewMs===null) reply.sendDate=false;
    else reply.setHeader('date',new Date(Date.now()+proxyClockSkewMs).toUTCString());
    const send=(status,data)=>data===undefined?reply.writeHead(status).end()
      :reply.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(data));
    if (pathname.startsWith('/fixture/')) return send(200,fixture(method,pathname,json()));
    if (['/oauth/token','/oauth/token/accessible-resources','/rest/oauth2/latest/token'].includes(pathname))
      return send(200,await readOAuth(method,pathname,request,url,json,content));
    const taskcup=state.provider==='taskcup',cloud=state.provider==='jira-cloud';
    const secret=cloud?'Basic '+Buffer.from('robot@example.test:'+token).toString('base64'):'Bearer '+token;
    if (state.revoked || ![secret,'Bearer '+authToken].includes(request.headers.authorization)) return send(401,{error:'synthetic denial'});
    if (!state.exists) return send(404);
    const jiraApi=(cloud?'/rest/api/3':'/rest/api/2');
    const api=taskcup?'/api':pathname.startsWith('/ex/jira/')?'/ex/jira/'+cloudId+jiraApi:jiraApi;
    if (taskcup && method==='GET' && pathname===api+'/peer-sync/changes') {
      state.changeReads++;
      const current='fixture-cursor-'+state.changeRevision;
      const changed=state.changeRevision>0 && url.searchParams.get('cursor')!==current;
      return send(200,{items:changed?[{id:taskcupId,key:state.remoteKey}]:[],cursor:current,more:false});
    }
    if (method==='GET' && [api+'/search',api+'/search/jql'].includes(pathname)) {
      const jql=url.searchParams.get('jql')??'';
      if (jql.startsWith('updated >= -')) {
        state.changeReads++;
        const issues=state.changeRevision>0?[{id:jiraId,key:state.remoteKey,fields:{updated:jiraDate(state.updated)}}]:[];
        return send(200,cloud?{issues,isLast:true}:{issues,startAt:0,total:issues.length,maxResults:50});
      }
      const marker=jql.match(/^labels = "(taskcup-sync-[0-9a-f]{32})"$/u)?.[1];
      assert.ok(marker);
      return send(200,{issues:state.labels.includes(marker)?[{id:jiraId,key:state.remoteKey}]:[]});
    }
    if (taskcup && method==='PUT' && pathname.startsWith(api+'/projects/097a8a65-a256-41ed-993a-3e9897ec0810/peer-site-sync/created-issues/')) {
      const data=json();
      assert.equal(data.typeId,'3f8129fb-cdbb-42da-9c02-58c2f59a4c02');
      assert.equal(typeof data.title,'string');
      editRecord(data);
      writes++;
      return send(200,{id:taskcupId,key:state.remoteKey});
    }
    if (!taskcup && method==='POST' && pathname===api+'/issue') {
      const {fields}=json();
      assert.deepEqual(fields.project,{key:'OPS'});
      assert.deepEqual(fields.issuetype,{id:'10012'});
      assert.equal(typeof fields.summary,'string');
      assert.ok(fields.labels.some(label=>/^taskcup-sync-[0-9a-f]{32}$/u.test(label)));
      editRecord(fields);
      writes++;
      return send(201,{id:jiraId,key:state.remoteKey,self:origin+api+'/issue/'+jiraId});
    }
    if (!taskcup && method==='POST' && pathname===api+'/issueLink') {
      const {type,inwardIssue,outwardIssue}=json();
      assert.equal(type.id,'14267');
      assert.equal(inwardIssue.key,state.remoteKey);
      assert.equal(outwardIssue.key,'OPS-46');
      state.links.push({id:String(++counter),type:{...type,name:'Article review',outward:'requires review by',inward:'reviews'},
        outwardIssue:{id:'14938',key:outwardIssue.key}});
      state.updated=date();
      return send(201);
    }
    const issuePrefix=api+(taskcup?'/issues/':'/issue/');
    if (!taskcup && method==='GET' && pathname.startsWith(issuePrefix)) {
      const identity=pathname.slice(issuePrefix.length);
      const neighbor=state.neighbors.find(({id,key})=>id===identity || key===identity);
      if (neighbor) return send(200,neighborRecord(neighbor));
    }
    const attachmentPath=cloud?api+'/attachment/content/':'/secure/attachment/';
    const object=pathname.startsWith(issuePrefix)?pathname.slice(issuePrefix.length).split('/'):undefined;
    if (object && ![taskcup?taskcupId:jiraId,state.remoteKey,state.alias].includes(object[0])) return send(404);
    const route=object?.slice(1).join('/');
    const isData=taskcup?route==='peer-site-sync/data':route==='';
    if (method==='GET' && isData) {
      if (state.failures.delete('slow-read')) {
        const current=state;
        current.waiting=true;
        await delay(4000);
        current.waiting=false;
        return send(503);
      }
      if (state.failures.delete('read')) return send(503);
      if (url.searchParams.get('expand')==='changelog') return send(200,{...record(),changelog:{
        startAt:0,maxResults:state.changelog.length,total:state.changelog.length,histories:state.changelog,
      }});
      return send(200,record());
    }
    if (method==='GET' && route==='changelog') {
      const startAt=Number(url.searchParams.get('startAt')??0);
      const maxResults=Number(url.searchParams.get('maxResults')??100);
      return send(200,{startAt,maxResults,total:state.changelog.length,values:state.changelog.slice(startAt,startAt+maxResults)});
    }
    if (method==='GET' && route==='peer-site-sync/field-versions') {
      if (url.searchParams.get('format')!=='revision') return send(200,state.fieldVersions);
      return state.fieldOrders?send(200,state.fieldOrders):send(400);
    }
    if (method==='GET' && route==='peer-site-sync/item-sources') return send(200,{comments:{},worklogs:{}});
    if (route==='' && (method==='PATCH'||method==='PUT')) {
      const data=json();
      if (taskcup && data.description!==undefined) assert.equal(data.descriptionVersion,state.descriptionVersion);
      if (taskcup && data.statusId!==undefined) assert.equal(data.expectedStatusId,state.status);
      editRecord(taskcup?data:data.fields);
      recordFieldChanges(taskcup?data:data.fields);
      writes++;
      return send(taskcup?200:204,taskcup?record():undefined);
    }
    if (route==='transitions') {
      const options=taskcup?statuses:jiraStatuses;
      if (method==='GET') return send(200,taskcup?options.map(id=>({id})):
        {transitions:options.map((id,index)=>({id:String(index+11),to:{id},name:'Move'}))});
      const selected=Number(json().transition.id)-11;
      assert.ok(options[selected]);
      if (state.failures.delete('transition')) return send(503);
      editRecord({status:options[selected]});
      recordFieldChanges({status:options[selected]});
      writes++;
      return send(204);
    }
    const commentRoute=taskcup?'comments':'comment';
    if ((route===commentRoute || taskcup && route==='peer-site-sync/comments') && method==='GET') {
      state.commentReads++;
      const comments=state.comments.map(commentMetadata);
      return send(200,taskcup?{items:comments,nextCursor:null}:{startAt:0,maxResults:100,total:comments.length,comments});
    }
    if ((!taskcup && route===commentRoute && method==='POST') || (taskcup && route?.startsWith('peer-site-sync/import-comments/'))) {
      const data=json();
      const marker=taskcup?route.split('/').at(-1):data.properties?.[0]?.value?.requestId;
      if (taskcup && state.receipts.has(marker)) return send(200,{id:state.receipts.get(marker)});
      const imported=taskcup && data.sourceId && state.comments.find(comment=>comment.source===data.sourceId);
      if (imported) return send(200,{id:imported.id});
      const comment=createComment(cloud?bodyText(data.body):data.body,marker,false,
        taskcup&&data.author?{name:data.author.name}:undefined);
      if (taskcup) comment.source=data.sourceId;
      state.receipts.set(marker,comment.id);
      writes++;
      if (state.failures.delete('comment-response')) return send(503);
      return send(taskcup?200:201,commentMetadata(comment));
    }
    if (route?.startsWith(commentRoute+'/') && ['PUT','PATCH'].includes(method)) {
      const comment=state.comments.find(item=>item.id===route.slice(commentRoute.length+1));
      if (!comment) return send(404);
      const data=json();
      if (taskcup && data.version!==comment.version) return send(409);
      comment.body=cloud?bodyText(data.body):data.body;
      comment.updated=date();
      comment.version++;
      state.commentRevision++;
      writes++;
      return send(200,commentMetadata(comment));
    }
    if (!taskcup && route==='worklog' && method==='GET') {
      const startAt=Number(url.searchParams.get('startAt')??0);
      const maxResults=Number(url.searchParams.get('maxResults')??100);
      return send(200,{startAt,maxResults,total:state.worklogs.length,worklogs:state.worklogs.slice(startAt,startAt+maxResults)});
    }
    if (!taskcup && route==='worklog' && method==='POST') {
      const entry=json();
      assert.equal(url.searchParams.get('adjustEstimate'),'leave');
      assert.equal(typeof entry.timeSpentSeconds,'number');
      assert.match(entry.started,/\+0000$/u);
      const saved={...entry,id:String(++counter),updated:jiraDate(date()),created:jiraDate(date()),
        author:{displayName:'Робот синхронизации',accountId:'000000:00000000-0000-4000-8000-000000000001'}};
      state.worklogs.push(saved);
      state.updated=date();
      return send(201,saved);
    }
    if (route==='attachments' && method==='GET') {
      state.attachmentReads++;
      return send(200,{items:state.files.map(fileMetadata),nextCursor:null});
    }
    if (route==='attachments' && method==='POST') {
      if (!taskcup) assert.equal(request.headers['x-atlassian-token'],'no-check');
      const {name,buffer}=multipart(request.headers['content-type'],content);
      const file=addFile(name,buffer);
      writes++;
      if (state.failures.delete('attachment-response')) return send(503);
      return send(taskcup?201:200,taskcup?fileMetadata(file):[fileMetadata(file)]);
    }
    const remoteAttachment=taskcup&&route?.startsWith('attachments/')?route.split('/')[1]
      :pathname.startsWith(attachmentPath)?pathname.slice(attachmentPath.length).split('/')[0]:undefined;
    if (remoteAttachment && method==='GET') {
      if (cloud) assert.equal(url.searchParams.get('redirect'),'false');
      const file=state.files.find(file=>file.id===remoteAttachment);
      if (!file) return send(404);
      const range=request.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
      if (range) {
        const [,from,to]=range;
        return reply.writeHead(206,{'content-range':`bytes ${from}-${to}/${file.buffer.length}`})
          .end(file.buffer.subarray(Number(from),Number(to)+1));
      }
      return reply.writeHead(200,{'content-type':'application/octet-stream'}).end(file.buffer);
    }
    return send(404,{error:'unknown fixture route'});
  } catch (error) {
    console.error(error instanceof Error?error.message:'Fixture validation failed');
    return reply.writeHead(422,{'content-type':'application/json'}).end(JSON.stringify({error:'Invalid fixture request'}));
  }
});
server.listen(9443,'0.0.0.0');
