import {ApiError} from '../../../core/errors';
import {dateOnly,list,object,person,present,reference,seconds,text,timestamp,url,values,type Row} from './fields';
import * as normalize from './json';
import type {RemoteAdapter} from './remote-cloud';
import {
  allPages, authError, entries, namedSource, numericSource, offsetPage, pageLimit, pageNumber, responseError, sliced, source, sourceError, usableItems,
  type Browse,type ProviderHttp,
} from './remote-http';

const rejectParent = (input:Browse) => { if (input.parent) throw sourceError(); };
const numberId = (value:unknown) => {
  const id = reference(value);
  if (!id || !/^[1-9]\d{0,39}$/.test(id)) throw responseError();
  return id;
};
const issueKey = (row:unknown) => numberId(object(row).id);

const bugzillaProduct = (http:ProviderHttp,ids:string[]) => http.get('/product',{ids:ids.join(','),include_fields:'id,name'})
  .then(result => entries(object(result.data).products));

export const bugzilla:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    rejectParent(input);
    const offset = pageNumber(input.cursor,0);
    const ids = entries(object((await http.get('/product_accessible')).data).ids);
    const {rows,next} = offsetPage(ids.slice(offset,offset+input.limit),input.cursor,input.limit,ids.length);
    return {items:rows.length ? usableItems(await bugzillaProduct(http,usableItems(rows,numberId)),namedSource) : [],next};
  },
  async *issues(http,id) {
    const [product] = await bugzillaProduct(http,[numericSource(id)]);
    const name = text(object(product).name);
    if (!name) throw sourceError();
    // Each page continues after the last bug ID, so bugs filed or removed during a long download
    // cannot shift the page boundary.
    for await (const item of http.issuePages(async cursor => {
      const after = cursor === undefined ? undefined : pageNumber(cursor);
      const result = await http.get('/bug',{product:name,limit:pageLimit,order:'bug_id',
        ...(after !== undefined && {f1:'bug_id',o1:'greaterthan',v1:after})});
      const rows = entries(object(result.data).bugs);
      return {rows,next:rows.length === pageLimit ? String(numberId(object(rows.at(-1)).id)) : undefined};
    })) {
      const issue = object(item);
      const id = numberId(issue.id);
      const result = await http.get('/bug/'+id+'/comment');
      const comments = entries(object(object(object(result.data).bugs)[id]).comments);
      const attachments = object(object((await http.get('/bug/'+id+'/attachment',{
        include_fields:'id,file_name,summary,is_private',exclude_fields:'data',
      })).data).bugs)[id];
      yield* normalize.bugzilla([{...issue,comments,attachments:list(attachments)}]);
    }
  },
};

export const mantis:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    rejectParent(input);
    const body = object((await http.get('/projects/')).data);
    return sliced(usableItems(entries(body.projects),namedSource),input);
  },
  async *issues(http,id) {
    numericSource(id);
    for await (const item of http.reconciledIssuePages(async cursor => {
      const page = pageNumber(cursor);
      const body = object((await http.get('/issues/',{project_id:id,page,page_size:pageLimit})).data);
      const rows = entries(body.issues);
      return {rows,next:rows.length===pageLimit ? String(page+1) : undefined};
    },issueKey)) yield* normalize.mantis([item]);
  },
};

async function redminePage(http:ProviderHttp,path:string,key:string,limit:number,cursor?:string,extra?:Record<string,string>) {
  const result = await http.get(path,{...extra,limit,offset:pageNumber(cursor,0)});
  const body = object(result.data);
  return offsetPage(entries(body[key]),cursor,limit,body.total_count);
}

async function redmineWorklogs(http:ProviderHttp,id:string) {
  const records = await allPages(cursor => redminePage(http,'/time_entries.json','time_entries',pageLimit,cursor,{issue_id:id}));
  return records.map(object).filter(entry => reference(object(entry.issue).id)===id).flatMap(entry => {
    const duration = seconds(entry.hours,'hours');
    const date = dateOnly(entry.spent_on);
    if (!duration || !date) return [];
    return [present({seconds:duration,startedAt:date+'T00:00:00Z',author:person(entry.user),comment:text(entry.comments)})];
  });
}

export const redmine:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    rejectParent(input);
    const {rows,next} = await redminePage(http,'/projects.json','projects',input.limit,input.cursor);
    return {items:usableItems(rows,namedSource),next};
  },
  async *issues(http,id) {
    numericSource(id);
    for await (const item of http.reconciledIssuePages(cursor => redminePage(http,'/issues.json','issues',pageLimit,cursor,{
      project_id:id,subproject_id:'!*',status_id:'*',sort:'id:asc',
    }),issueKey)) {
      const itemId = numberId(object(item).id);
      const data = await http.get('/issues/'+itemId+'.json',{include:'journals,relations,attachments'});
      const issue = object(object(data.data).issue);
      const worklogs = Number(issue.spent_hours ?? object(item).spent_hours) > 0 ? await redmineWorklogs(http,itemId) : undefined;
      for (const row of normalize.redmine([{...object(item),...issue}])) yield present({...row,worklogs});
    }
  },
};

async function rpc(http:ProviderHttp,method:string,params:unknown[] = []) {
  const body = object((await http.post('/login/rpc',{method,params,id:1})).data);
  const code = object(body.error).code;
  if (code === 401 || code === 403) throw authError();
  if (body.id !== 1 || body.error || !('result' in body)) throw responseError();
  return body.result;
}
function rpcTime(value:unknown) {
  const date = list(object(value).__jsonclass__);
  return date[0] === 'datetime' && typeof date[1] === 'string' ? timestamp(date[1]+'Z') : timestamp(value);
}

const tracId = 'trac-instance';
export const trac:RemoteAdapter = {
  checkSource(id) { if (id !== tracId) throw sourceError(); return id; },
  async sources(http,input) {
    rejectParent(input);
    const methods = entries(await rpc(http,'system.listMethods'));
    if (!methods.includes('ticket.query') || !methods.includes('ticket.get')) throw authError();
    return sliced([source(tracId,'Trac')],input);
  },
  async *issues(http,id) {
    trac.checkSource(id);
    for await (const item of http.reconciledIssuePages(async cursor => {
      const page = pageNumber(cursor);
      const rows = entries(await rpc(http,'ticket.query',[`order=id&max=${pageLimit}&page=${page}`]));
      return {rows,next:rows.length===pageLimit ? String(page+1) : undefined};
    },numberId)) {
      const number = Number(numberId(item));
      if (!Number.isSafeInteger(number)) throw responseError();
      const [sourceId,,,raw] = entries(await rpc(http,'ticket.get',[number]));
      const ticket = object(raw);
      const changes = entries(await rpc(http,'ticket.changeLog',[number]));
      const comments = changes.map(list).filter(change => change[2] === 'comment' && text(change[4]))
        .map(change => present({body:change[4],author:text(change[1]),createdAt:rpcTime(change[0])}));
      yield present({sourceId:reference(sourceId),title:text(ticket.summary),description:text(ticket.description),
        status:text(ticket.status),type:text(ticket.type),priority:text(ticket.priority),assignee:text(ticket.owner),
        reporter:text(ticket.reporter),components:values([ticket.component],text),versions:values([ticket.version],text),
        labels:text(ticket.keywords)?.split(/[,\s]+/).filter(Boolean),comments});
    }
  },
};

async function pivotalPage(http:ProviderHttp,path:string,cursor?:string,fields?:string) {
  const result = await http.get(path,{limit:pageLimit,offset:pageNumber(cursor,0),fields});
  const total = Number(result.headers['x-tracker-pagination-total']);
  return offsetPage(entries(result.data),cursor,pageLimit,Number.isFinite(total) ? total : undefined);
}

export const pivotal:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    rejectParent(input);
    return sliced(usableItems(entries((await http.get('/projects')).data),namedSource),input);
  },
  async *issues(http,id) {
    const path = '/projects/'+numericSource(id);
    const memberships = (await allPages(cursor => pivotalPage(http,path+'/memberships',cursor))).map(object);
    const people = new Map(memberships.map(({person}) => [reference(object(person).id),person]));
    for await (const item of http.reconciledIssuePages(cursor => pivotalPage(http,path+'/stories',cursor,':default,labels'),issueKey)) {
      const story = object(item);
      const storyPath = path+'/stories/'+numberId(story.id);
      const records = await allPages(cursor => pivotalPage(http,storyPath+'/comments',cursor,':default,file_attachments'));
      const comments = records.map(item => {
        const row = object(item);
        return {...row,person:people.get(reference(row.person_id)) ?? row.person};
      });
      const attachments = comments.flatMap(comment => list(object(comment).file_attachments)).map(object).flatMap(file => {
        const uri = http.resourceUrl(file.download_url);
        return uri ? [present({uri,name:text(file.filename)})] : [];
      });
      for (const row of normalize.pivotal([{...story,comments,
        owners:list(story.owner_ids).map(id => people.get(reference(id))),requested_by:people.get(reference(story.requested_by_id)),
      }])) yield present({...row,attachments});
    }
  },
};

async function fogbugzRequest(http:ProviderHttp,body:Row) {
  const result = object((await http.post('/f/api/0/jsonapi',body)).data);
  const errors = list(result.errors);
  if (errors.length) {
    if ([result.errorCode,...errors.map(error => object(error).code)].some(code => code === '3' || code === 3)) throw authError();
    throw responseError();
  }
  if (!result.data) throw responseError();
  return object(result.data);
}

const fogbugzProjects = (http:ProviderHttp) => fogbugzRequest(http,{cmd:'listProjects'}).then(data => entries(data.projects));
const fogbugzColumns = ['ixBug','ixProject','sTitle','sStatus','sPersonAssignedTo','sPersonOpenedBy','sPriority','ixBugParent',
  'dtDue','tags','sArea','events','hrsOrigEst','hrsCurrEst'];
const dayMs = 864e5;
const day = (index:number) => new Date(index*dayMs).toISOString().slice(0,10);

async function fogbugzCases(http:ProviderHttp,query:string,cursor?:string) {
  const pending = cursor ? JSON.parse(cursor) as [number,number][] :
    [[Math.floor(Date.UTC(1995,0,1)/dayMs),Math.floor(Date.UTC(2100,0,1)/dayMs)]] as [number,number][];
  while (pending.length) {
    const [from,to] = pending.pop()!;
    const q = query+` opened:"${day(from)}..${day(to)}"`;
    const count = await fogbugzRequest(http,{cmd:'search',q,max:1,cols:['ixBug']});
    if (typeof count.totalHits !== 'number') throw responseError();
    if (!count.totalHits) continue;
    if (count.totalHits > pageLimit && from < to) {
      const middle = Math.floor((from+to)/2);
      pending.push([middle+1,to],[from,middle]);
      continue;
    }
    const result = await fogbugzRequest(http,{cmd:'search',q,max:Math.min(100_000,count.totalHits),cols:fogbugzColumns});
    const rows = entries(result.cases);
    if (rows.length !== result.totalHits) throw new ApiError(400,'IMPORT_PROVIDER_LIMIT','The provider limited the results for the selected source');
    return {rows,next:pending.length ? JSON.stringify(pending) : undefined};
  }
  return {rows:[]};
}

export const fogbugz:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    rejectParent(input);
    return sliced(usableItems(await fogbugzProjects(http),item => source(object(item).ixProject,object(item).sProject)),input);
  },
  async *issues(http,id) {
    numericSource(id);
    const project = (await fogbugzProjects(http)).map(object).find(row => reference(row.ixProject)===id);
    const name = text(project?.sProject);
    if (!name) throw sourceError();
    const query = 'project:'+JSON.stringify(name);
    for await (const item of http.issuePages(cursor => fogbugzCases(http,query,cursor))) {
      const row = object(item);
      if (reference(row.ixProject) !== id) continue;
      for (const issue of normalize.fogbugz([row])) yield present({...issue,
        dueDate:dateOnly(row.dtDue),originalEstimate:seconds(row.hrsOrigEst,'hours'),remainingEstimate:seconds(row.hrsCurrEst,'hours'),
        attachments:values(list(row.events).flatMap(event => list(object(event).attachments)),attachment => url(object(attachment).url)),
      });
    }
  },
};
