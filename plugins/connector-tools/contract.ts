import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const scopes=['read','write','manage:webhook','offline_access'] as const;
export const actionSpecs={
  createIssue:{label:'Create issue', description:'Create an issue in a Taskcup project.', method:'POST', path:'/api/projects/{projectId}/issues',
    required:['projectId','title'], optional:['description','typeId','priorityId','assigneeId','parentId','dueDate']},
  updateIssue:{label:'Update issue',description:'Update the chosen fields of a Taskcup issue.',method:'PATCH',path:'/api/issues/{issueKey}',
    required:['issueKey'],optional:['title','description','descriptionVersion','priorityId','assigneeId','parentId','dueDate']},
  addComment:{label:'Add comment',description:'Add a comment to a Taskcup issue.',method:'POST',path:'/api/issues/{issueKey}/comments',
    required:['issueKey','body'],optional:[]},
  transitionIssue:{label:'Transition issue',description:'Move a Taskcup issue to a status allowed by its workflow.',method:'PATCH',path:'/api/issues/{issueKey}',
    required:['issueKey','statusId'],optional:[]},
  searchIssues:{label:'Search issues with TQL',description:'Search visible issues and optionally continue from a page cursor.',method:'GET',path:'/api/query/search',
    required:['q'],optional:['cursor','limit']},
  getIssue:{label:'Get issue',description:'Read a Taskcup issue including the description version needed for an edit.',method:'GET',path:'/api/issues/{issueKey}',
    required:['issueKey'],optional:[]},
} as const;
export const triggerSpecs={
  issueCreated:{label:'Issue created',event:'issue.created'},
  issueUpdated:{label:'Issue updated',event:'issue.updated'},
  issueTransitioned:{label:'Issue transitioned',event:'issue.updated',filter:'issueTransitioned'},
  commentAdded:{label:'Comment added',event:'issue.commented'},
  versionCreated:{label:'Version created',event:'releases.changed',filter:'versionCreated'},
} as const;
export const fields={
  projectId:{label:'Project ID',type:'string'}, issueKey:{label:'Issue key',type:'string'}, title:{label:'Title',type:'string'},
  description:{label:'Description',type:'string'}, descriptionVersion:{label:'Description version',type:'integer'},
  typeId:{label:'Issue type ID',type:'string'}, priorityId:{label:'Priority ID',type:'string'}, assigneeId:{label:'Assignee ID',type:'string'},
  dueDate:{label:'Due date (YYYY-MM-DD)',type:'string'}, parentId:{label:'Parent issue ID',type:'string'},
  body:{label:'Comment',type:'string'}, statusId:{label:'Destination status ID',type:'string'},
  q:{label:'TQL query',type:'string'}, cursor:{label:'Page cursor',type:'string'}, limit:{label:'Page size',type:'integer'},
} as const;

export type ActionName=keyof typeof actionSpecs;
export type TriggerName=keyof typeof triggerSpecs;
export type FieldName=keyof typeof fields;
type Input=Record<string,unknown>;
export type ActionRequest={method:'GET'|'POST'|'PATCH';path:string;body?:Input;query?:Input};
export const actionNames=Object.keys(actionSpecs) as ActionName[];
export const triggerNames=Object.keys(triggerSpecs) as TriggerName[];

const uuid=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const issueKey=/^[a-z][a-z0-9_]{1,254}-[1-9][0-9]{0,9}$/i;
export function projectPath(project:unknown) {
  if (typeof project!=='string' || !uuid.test(project)) throw Error('A valid project ID is required');
  return project;
}

export function actionRequest(action:ActionName,input:Input):ActionRequest {
  const spec=actionSpecs[action];
  let path:string=spec.path;
  if (path.includes('{projectId}')) path=path.replace('{projectId}',projectPath(input.projectId));
  if (path.includes('{issueKey}')) {
    if (typeof input.issueKey!=='string' || !issueKey.test(input.issueKey)) throw Error('A valid issue key is required');
    path=path.replace('{issueKey}',input.issueKey.toUpperCase());
  }
  const values:Input={};
  for (const name of [...spec.required,...spec.optional]) {
    if (name==='projectId' || name==='issueKey') continue;
    const value=input[name];
    if (value!==undefined) values[name]=fields[name].type==='integer' && typeof value==='string' && /^\d+$/.test(value) ? Number(value) : value;
  }
  if (action==='updateIssue' && ('description' in values)!==('descriptionVersion' in values))
    throw Error('Provide the current description version with each description update');
  return spec.method==='GET'?{method:spec.method,path,...(Object.keys(values).length && {query:values})}:{method:spec.method,path,body:values};
}

export const hookEvents=(trigger:TriggerName)=>[triggerSpecs[trigger].event];
export const hooksPath=(projectId:unknown)=>'/api/oauth/projects/'+projectPath(projectId)+'/webhooks';
export const hookPath=(projectId:unknown,id:unknown)=>{
  if (typeof id!=='string' || !uuid.test(id)) throw Error('Invalid webhook ID');
  return hooksPath(projectId)+'/'+id;
};

export function hookInput(trigger:TriggerName,url:string) {
  const spec=triggerSpecs[trigger];
  return {url,events:hookEvents(trigger),autoRenew:true,...('filter' in spec && {trigger:spec.filter})};
}

function object(value:unknown):Input|undefined {
  return value && typeof value==='object' && !Array.isArray(value)?value as Input:undefined;
}

export function hookRecords(trigger:TriggerName,event:unknown) {
  const envelope=object(event);
  if (!envelope || envelope.version!==1 || envelope.event!==triggerSpecs[trigger].event ||
      typeof envelope.id!=='string' || typeof envelope.time!=='string' || !Array.isArray(envelope.objects)) return [];
  return envelope.objects.flatMap((value:unknown)=>{
    const item=object(value);
    if (!item || typeof item.id!=='string') return [];
    if (trigger==='versionCreated') {
      if (item.kind!=='release' || item.operation!=='create') return [];
    } else if (item.kind!=='issue') return [];
    else if (trigger==='commentAdded' && typeof object(item.comment)?.id!=='string') return [];
    else if (trigger==='issueTransitioned' && (!Array.isArray(item.changes) || !item.changes.some((value:unknown)=>{
      const change=object(value);
      return change?.field==='statusId' && typeof change.before==='string' && typeof change.after==='string' && change.before!==change.after;
    }))) return [];
    const commentId=object(item.comment)?.id;
    return [{id:envelope.id+':'+item.id+(typeof commentId==='string'?':'+commentId:''),event:envelope.event,time:envelope.time,object:item}];
  });
}

export type HookSignatures = Record<string,number>;
const signatureWindow = 300;

export function verifyHook(raw:Buffer|string,header:string,secret:string,seen:HookSignatures,now=Date.now()/1000) {
  const [first,...rest]=header.split(',');
  const time=/^t=(\d{1,12})$/.exec(first??'')?.[1];
  if (!time || Math.abs(now-Number(time))>signatureWindow) return false;
  const expected=createHmac('sha256',secret).update(time+'.').update(raw).digest();
  if (!rest.some(value=>/^v1=[0-9a-f]{64}$/.test(value) && timingSafeEqual(expected,Buffer.from(value.slice(3),'hex'))))
    return false;
  for (const [signature,expires] of Object.entries(seen)) {
    if (expires<now) delete seen[signature];
  }
  const signature=createHash('sha256').update(expected).digest('hex');
  if (Object.hasOwn(seen,signature)) return false;
  seen[signature]=Number(time)+signatureWindow;
  return true;
}

export function taskcupOrigin(value:unknown) {
  if (typeof value!=='string' || !URL.canParse(value)) throw Error('Provide the Taskcup HTTPS origin');
  const parsed=new URL(value);
  if (parsed.protocol!=='https:' || parsed.pathname!=='/' || parsed.search || parsed.hash || parsed.username || parsed.password)
    throw Error('Provide the Taskcup HTTPS origin');
  return parsed.origin;
}
