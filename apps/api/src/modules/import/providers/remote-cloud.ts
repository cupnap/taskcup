import {list, object, reference, text, type Row} from './fields';
import * as normalize from './json';
import {
  allPages, entries, namedSource, numericSource, pageLimit, pageNumber, pages, rateLimit, responseError, scopeId, sliced, source, sourceError, usableItems,
  type Browse,type ProviderHttp,type ProviderPage,type Sources,
} from './remote-http';

export interface RemoteAdapter {
  sources(http:ProviderHttp,input:Browse):Promise<Sources>;
  issues(http:ProviderHttp,id:string):AsyncIterable<Row>;
  checkSource(id:string):string;
}

const issueId = (value:unknown) => {
  const id = reference(value);
  if (!id || !/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw responseError();
  return id;
};

const trelloId = (id:string) => {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw sourceError();
  return id;
};

async function trelloPage(http:ProviderHttp,path:string, query:Record<string,string|boolean>,cursor?:string):Promise<ProviderPage> {
  const rows = entries((await http.get(path,{...query,limit:pageLimit,before:cursor})).data);
  return {rows,next:rows.length===pageLimit ? issueId(object(rows.at(-1)).id) : undefined};
}

export const trello:RemoteAdapter = {
  checkSource:trelloId,
  async sources(http,input) {
    const path = input.parent ? '/organizations/'+trelloId(input.parent)+'/boards' : '/members/me/boards';
    const rows = entries((await http.get(path,{fields:'name',filter:'all'})).data);
    return sliced(usableItems(rows,namedSource),input);
  },
  async *issues(http,id) {
    const path = '/boards/'+trelloId(id);
    const lists = entries((await http.get(path+'/lists',{filter:'all',fields:'name'})).data);
    const members = entries((await http.get(path+'/members',{fields:'fullName,username'})).data);
    for await (const item of http.issuePages(cursor => trelloPage(http,path+'/cards',{
      filter:'all',fields:'name,desc,due,idList,idMembers,labels,badges',attachments:true,attachment_fields:'url',
    },cursor))) {
      const card = object(item);
      const comments = object(card.badges).comments;
      const actions = typeof comments === 'number' && comments > 0 ? await allPages(cursor => trelloPage(http,
        '/cards/'+issueId(card.id)+'/actions',{filter:'commentCard',memberCreator:true},cursor)) : [];
      yield* normalize.trello({cards:[card],lists,members,actions});
    }
  },
};

function asanaPage(result:unknown):ProviderPage {
  const data = object(result);
  return {rows:entries(data.data),next:text(object(data.next_page).offset)};
}
const asanaFields = 'name,notes,completed,due_on,due_at,num_subtasks,parent.gid,assignee.email,assignee.name,created_by.email,created_by.name,'+
  'tags.name,memberships.project.gid,memberships.section.name';
async function* asanaTasks(http:ProviderHttp,path:string,sourceId:string,seen:Set<string>,nested = false):AsyncIterable<Row> {
  const load = async (cursor?:string) => asanaPage((await http.get(path,{offset:cursor,limit:pageLimit,opt_fields:asanaFields})).data);
  for await (const item of nested ? pages(load) : http.issuePages(load)) {
    const task = object(item);
    const id = issueId(task.gid);
    if (seen.has(id) || (await http.visited([id])).has(id)) continue;
    seen.add(id);
    const stories = await allPages(async cursor => asanaPage((await http.get('/tasks/'+id+'/stories',{
      offset:cursor,limit:pageLimit,resource_subtype:'comment_added',opt_fields:'resource_subtype,text,created_by.email,created_by.name,created_at',
    })).data));
    const attachments = await allPages(async cursor => asanaPage((await http.get('/attachments',{
      parent:id,offset:cursor,limit:pageLimit,opt_fields:'download_url,permanent_url',
    })).data));
    const memberships = list(task.memberships).filter(item => reference(object(object(item).project).gid) === sourceId);
    yield* normalize.asana([{...task,memberships,stories,attachments}]);
    if (typeof task.num_subtasks === 'number' && task.num_subtasks > 0)
      yield* asanaTasks(http,'/tasks/'+id+'/subtasks',sourceId,seen,true);
  }
}

export const asana:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    const path = input.parent ? '/workspaces/'+scopeId(input.parent,'workspace')+'/projects' : '/workspaces';
    const {rows,next} = asanaPage((await http.get(path,{limit:input.limit,offset:input.cursor,opt_fields:'gid,name'})).data);
    return {items:usableItems(rows,item => {
      const row = object(item);
      return source(input.parent ? row.gid : 'workspace:'+issueId(row.gid),row.name,Boolean(input.parent));
    }),next};
  },
  issues(http,id) { return asanaTasks(http,'/projects/'+numericSource(id)+'/tasks',id,new Set()); },
};

async function graph(http:ProviderHttp,query:string,variables:Row) {
  const body = object((await http.post('',{query,variables})).data);
  const errors = list(body.errors);
  if (errors.length) {
    const codes = errors.map(error => object(object(error).extensions).code);
    if (codes.some(code => code==='ComplexityException' || code==='RATE_LIMIT_EXCEEDED') ||
        errors.some(error => typeof object(object(error).extensions).retry_in_seconds === 'number')) {
      const retry = object(object(errors[0]).extensions).retry_in_seconds;
      throw rateLimit(typeof retry === 'number' && Number.isFinite(retry) ? retry*1000 : 30_000);
    }
    if (codes.some(code => code==='UserUnauthorizedException' || code==='USER_UNAUTHORIZED')) throw sourceError();
    throw responseError();
  }
  if (!body.data) throw responseError();
  return object(body.data);
}

const itemFields = `id name creator { id name email }
  column_values { id type text ... on PeopleValue { persons_and_teams { id kind } } }
  assets { id name public_url url }`;
const itemsPage = `cursor items { ${itemFields} subitems { ${itemFields} } }`;

async function mondayPage(http:ProviderHttp,id:string,cursor?:string):Promise<ProviderPage> {
  const pageSize = 25;
  if (cursor) {
    const data = await graph(http,`query ImportMore($cursor:String!,$limit:Int!) {
      next_items_page(cursor:$cursor,limit:$limit) { ${itemsPage} }
    }`,{cursor,limit:pageSize});
    const page = object(data.next_items_page);
    return {rows:entries(page.items),next:text(page.cursor)};
  }
  const data = await graph(http,`query ImportItems($id:[ID!]!,$limit:Int!) {
    boards(ids:$id) { items_page(limit:$limit) { ${itemsPage} } }
  }`,{id:[id],limit:pageSize});
  const board = entries(data.boards)[0];
  if (!board) throw sourceError();
  const page = object(object(board).items_page);
  return {rows:entries(page.items),next:text(page.cursor)};
}

async function mondayUpdates(http:ProviderHttp,id:string,cursor?:string):Promise<ProviderPage> {
  const page = pageNumber(cursor);
  const data = await graph(http,`query ImportUpdates($id:[ID!]!,$page:Int!,$limit:Int!) {
    items(ids:$id) { updates(page:$page,limit:$limit) { id text_body body creator { id email name } created_at } }
  }`,{id:[id],page,limit:pageLimit});
  const rows = entries(object(entries(data.items)[0]).updates);
  return {rows,next:rows.length===pageLimit ? String(page+1) : undefined};
}

async function mondayIssue(http:ProviderHttp,item:unknown):Promise<Row> {
  const row = object(item);
  const id = issueId(row.id);
  const updates = await allPages(cursor => mondayUpdates(http,id,cursor));
  const columnValues = list(row.column_values).map(object);
  const selectedPerson = list(columnValues.find(column => column.type==='people')?.persons_and_teams).map(object)
    .find(person => person.kind==='person');
  if (selectedPerson) {
    const data = await graph(http,'query ImportPerson($id:[ID!]!) { users(ids:$id) { id name email } }',{id:[issueId(selectedPerson.id)]});
    Object.assign(selectedPerson,object(entries(data.users)[0]));
  }
  const subitems:Row[] = [];
  for (const child of list(row.subitems)) subitems.push(await mondayIssue(http,child));
  return {...row,column_values:columnValues,updates,subitems};
}

export const monday:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) {
    const page = pageNumber(input.cursor);
    const query = input.parent
      ? 'query ImportBoards($id:[ID!]!,$page:Int!,$limit:Int!) { boards(workspace_ids:$id,page:$page,limit:$limit,state:all) { id name } }'
      : 'query ImportWorkspaces($page:Int!,$limit:Int!) { workspaces(page:$page,limit:$limit) { id name } }';
    const data = await graph(http,query,{...(input.parent && {id:[scopeId(input.parent,'workspace')]}),page,limit:input.limit});
    const rows = entries(input.parent ? data.boards : data.workspaces);
    return {items:usableItems(rows,item => {
      const row = object(item);
      return source(input.parent ? row.id : 'workspace:'+issueId(row.id),row.name,Boolean(input.parent));
    }),next:rows.length===input.limit ? String(page+1) : undefined};
  },
  async *issues(http,id) {
    numericSource(id);
    for await (const item of http.issuePages(cursor => mondayPage(http,id,cursor))) yield* normalize.monday([await mondayIssue(http,item)]);
  },
};

async function clickupSources(http:ProviderHttp,input:Browse) {
  const parent = input.parent;
  const unpack = async (path:string,key:string,archived?:boolean) =>
    entries(object((await http.get(path,{archived})).data)[key]);
  const container = (prefix:string) => (item:unknown) => source(prefix+':'+issueId(object(item).id),object(item).name,false);
  const containers = async (path:string,key:string,prefix:string) => usableItems(await unpack(path,key,false),container(prefix));
  if (!parent) return containers('/team','teams','workspace');
  if (parent.startsWith('workspace:')) return containers('/team/'+scopeId(parent,'workspace')+'/space','spaces','space');
  if (parent.startsWith('space:')) {
    const path = '/space/'+scopeId(parent,'space');
    const folders = (await unpack(path+'/folder','folders',false)).map(item => ({item,read:container('folder')}));
    const lists = (await unpack(path+'/list','lists',false)).map(item => ({item,read:namedSource}));
    return usableItems([...folders,...lists],({item,read}) => read(item));
  }
  return usableItems(await unpack('/folder/'+scopeId(parent,'folder')+'/list','lists',false),namedSource);
}

async function clickupComments(http:ProviderHttp,id:string,cursor?:string):Promise<ProviderPage> {
  const [start,start_id] = cursor?.split(':') ?? [];
  const rows = entries(object((await http.get('/task/'+id+'/comment',{start,start_id})).data).comments);
  if (rows.length < 25) return {rows};
  const last = object(rows.at(-1));
  return {rows,next:issueId(last.date)+':'+issueId(last.id)};
}

export const clickup:RemoteAdapter = {
  checkSource:numericSource,
  async sources(http,input) { return sliced(await clickupSources(http,input),input); },
  async *issues(http,id) {
    const path = '/list/'+numericSource(id)+'/task';
    for await (const item of http.reconciledIssuePages(async cursor => {
      const page = pageNumber(cursor,0);
      const body = object((await http.get(path,{page,order_by:'id',include_closed:true,subtasks:true})).data);
      const rows = entries(body.tasks);
      return {rows,next:rows.length && (body.last_page===false || body.last_page!==true && rows.length===100) ? String(page+1) : undefined};
    },row => issueId(object(row).id))) {
      const task = object(item);
      const id = issueId(task.id);
      const detail = Array.isArray(task.attachments) ? task : object((await http.get('/task/'+id)).data);
      const comments = await allPages(cursor => clickupComments(http,id,cursor));
      yield* normalize.clickup([{...task,...detail,comments}]);
    }
  },
};

function githubSource(id:string) {
  if (!/^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,120}$/.test(id) || /\/(?:\.|\.\.)$/.test(id)) throw sourceError();
  return id;
}

async function githubPage(http:ProviderHttp,path:string,cursor:string|undefined,limit:number):Promise<ProviderPage> {
  const page = pageNumber(cursor);
  const result = await http.get(path,{per_page:limit,page});
  // Follow pagination using the original endpoint only. Never send authorization to a URL from Link.
  const link = result.headers.link;
  return {rows:entries(result.data),next:typeof link === 'string' && /;\s*rel="next"/.test(link) ? String(page+1) : undefined};
}

const githubInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

// Issues are read in ascending order of their last change from that change onward, so an issue
// created or deleted while the download waits cannot shift a page boundary. An issue seen
// again after a later change is skipped by its source key.
async function githubIssuePage(http:ProviderHttp,path:string,cursor:string|undefined):Promise<ProviderPage> {
  const [since,position] = cursor === undefined ? [undefined,undefined] : cursor.split('|');
  if (since !== undefined && (since !== '' && !githubInstant.test(since) || position === undefined)) throw sourceError();
  const page = pageNumber(position);
  const result = await http.get(path,{per_page:pageLimit,page,state:'all',sort:'updated',direction:'asc',since:since || undefined});
  const rows = entries(result.data);
  const link = result.headers.link;
  if (typeof link !== 'string' || !/;\s*rel="next"/.test(link)) return {rows};
  const last = text(object(rows.at(-1)).updated_at);
  const seconds = last && githubInstant.test(last) ? Math.floor(Date.parse(last)/1000) : NaN;
  // GitHub filters with "updated after", so retain every issue at the boundary second.
  const boundary = Number.isFinite(seconds) ? new Date((seconds-1)*1000).toISOString().replace('.000Z','Z') : undefined;
  return {rows,next:boundary && (!since || Date.parse(boundary)>Date.parse(since)) ? boundary+'|1' : (since ?? '')+'|'+(page+1)};
}

export const github:RemoteAdapter = {
  checkSource:githubSource,
  async sources(http,input) {
    if (input.parent) throw sourceError();
    const {rows,next} = await githubPage(http,'/user/repos',input.cursor,input.limit);
    return {items:usableItems(rows,item => source(object(item).full_name,object(item).full_name)),next};
  },
  async *issues(http,id) {
    const path = '/repos/'+githubSource(id)+'/issues';
    const issues = http.issuePages(async cursor => {
      const page = await githubIssuePage(http,path,cursor);
      const keyed = page.rows.map(object).filter(issue => !issue.pull_request)
        .map(issue => ({issue,id:issueId(issue.id)}));
      const visited = await http.visited(keyed.map(({id}) => id));
      return {rows:keyed.filter(({id}) => !visited.has(id)).map(({issue}) => issue),next:page.next};
    });
    for await (const item of issues) {
      const issue = object(item);
      const comments = typeof issue.comments === 'number' && issue.comments>0
        ? await allPages(cursor => githubPage(http,path+'/'+issueId(issue.number)+'/comments',cursor,pageLimit)) : [];
      yield* normalize.github([{...issue,comments}]);
    }
  },
};
