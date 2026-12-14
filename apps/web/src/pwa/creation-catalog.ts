import {
  checklistTemplateSchema,componentOptionSchema,customFieldResponseSchema,defaultEditorSettings,editorSettingsSchema,
  isVersionCustomField,issueSecurityCreationOptionsSchema,screenSchema,teamOptionSchema,versionOptionSchema,worklogSettingsSchema,
  type CustomFieldDefinition,type IssueOptions,type OfflineIssue,type Page,type Project,type RosterMember,
  type SiteSettingsPublic,type TeamOption,type User,
} from '@taskcup/shared';
import {get,RequestError} from '../client';
import {readCreationCatalog,readOffline,storeCreationCatalog,type OfflineCreationCatalog,type OfflineCreationProject} from './storage';

const initialProjects = 8;
const savedProjects = 12;
const maxListRows = 1_000;
const absent = (error:unknown) => error instanceof RequestError && (error.status===403 || error.status===404);
const pathOf = (id:string) => '/projects/'+id;
const query = (path:string, params:Record<string,string>) => path+'?'+new URLSearchParams(params);
const projectChoice = ({id,key,name}:Project) => ({id,key,name});
const profilePath = '/profile';
const sitePath = '/site/settings';
const teamsPath = '/teams';
const timeTrackingPath = '/worklog/settings';

function load<T>(path:string) {
  return get<T>(path,{background:true,signal:AbortSignal.timeout(8000)});
}

async function list<T>(path:string) {
  const items:T[] = [];
  let cursor:string|undefined;
  do {
    const params = new URLSearchParams({limit:'50'});
    if (cursor) params.set('cursor',cursor);
    const next:Page<T> = await load(path+(path.includes('?') ? '&' : '?')+params);
    items.push(...next.items);
    cursor = next.nextCursor ?? undefined;
  } while (cursor && items.length<maxListRows);
  return items;
}

async function optional<T>(promise:Promise<T>,fallback:T):Promise<T> {
  try { return await promise; }
  catch (error) {
    if (absent(error)) return fallback;
    throw error;
  }
}

async function parseList<T>(path:string,schema:{parse(input:unknown):T}) {
  const rows = await optional(list<unknown>(path),[]);
  return rows.map(row=>schema.parse(row));
}

async function downloadProject(project:Project):Promise<OfflineCreationProject> {
  const path = pathOf(project.id);
  const fields = path+'/custom-fields';
  const resources:OfflineCreationProject['resources'] = {};
  const lists:OfflineCreationProject['lists'] = {};
  const options = await load<IssueOptions>(path+'/issue-options');
  const security = path+'/permission-levels/create-options';
  const templatesPath = path+'/issue-ops/templates';
  const membersPath = path+'/members';
  const versionsPath = path+'/versions/options';
  const available:CustomFieldDefinition[] = [];
  for (const {id:typeId} of options.types) {
    const screenPath = query(path+'/screens/create',{typeId});
    const fieldsPath = query(fields,{typeId});
    const [screen,definitions] = await Promise.all([
      load<unknown>(screenPath).then(value=>screenSchema.nullable().parse(value)),
      parseList(fieldsPath,customFieldResponseSchema),
    ]);
    resources[screenPath] = screen;
    lists[fieldsPath] = definitions;
    available.push(...definitions);
  }
  const usesMembers = project.actions.includes('issue.assign') || available.some(({kind}) => kind==='user' || kind==='users');
  const usesGroups = project.actions.includes('permissions.manage') && available.some(({kind}) => kind==='group' || kind==='groups');
  if (usesMembers) lists[membersPath] = (await optional(list<RosterMember>(membersPath),[]))
    .map(({userId,name,active,serviceAccount,role}) => ({userId,name,active,serviceAccount,role}));
  if (usesGroups) {
    const groups = fields+'/picker/groups';
    lists[groups] = (await optional(list<{id:string;name:string}>(groups),[])).map(({id,name})=>({id,name}));
  }
  lists[path+'/components/options'] = await parseList(path+'/components/options',componentOptionSchema);
  lists[versionsPath] = await parseList(versionsPath,versionOptionSchema);
  if (available.some(({kind}) => isVersionCustomField(kind)))
    lists[versionsPath+'?status=archived'] = await parseList(versionsPath+'?status=archived',versionOptionSchema);
  if (project.actions.includes('permissions.security')) {
    const reply = await optional(load<unknown>(security),undefined);
    resources[security] = reply===undefined ? {canSet:false,levels:[],defaultLevelId:null}
      : issueSecurityCreationOptionsSchema.parse(reply);
  }
  resources[templatesPath] = (await optional(load<{typeId:string;description:string}[]>(templatesPath),[]))
    .map(({typeId,description})=>({typeId,description}));
  const renderer = await optional(load<unknown>(path+'/editor-settings').then(value=>
    editorSettingsSchema.parse(value).renderers.description),defaultEditorSettings.renderers.description);
  const templates = await parseList(path+'/checklist-templates',checklistTemplateSchema);
  const choices:IssueOptions = {
    types:options.types.map(({id,name,position,subtask,epic,isDefault,hierarchyLevel}) =>
      ({id,name,position,subtask,epic,isDefault,hierarchyLevel})),
    priorities:options.priorities.map(({id,name,position,isDefault}) => ({id,name,position,isDefault})),
    statuses:options.statuses.map(({id,name,position,isDefault,category}) => ({id,name,position,isDefault,category})),
    topHierarchyLevel:options.topHierarchyLevel,
  };
  return {project:{...projectChoice(project),actions:project.actions},options:choices,renderer,templates,resources,lists};
}

let downloading:{userId:string;job:Promise<boolean>}|undefined;

export function prepareCreationCatalog(userId:string,preferred?:string) {
  const start = () => downloadCatalog(userId,preferred);
  if (downloading?.userId===userId && !preferred) return downloading.job;
  const job = downloading?.userId===userId ? downloading.job.then(start,start) : start();
  downloading = {userId,job};
  void job.finally(() => { if (downloading?.job===job) downloading=undefined; }).catch(() => undefined);
  return job;
}

async function downloadCatalog(userId:string,preferred?:string) {
  const data = readOffline();
  if (data?.userId!==userId || !data.creationProjectIds || !navigator.onLine) return false;
  const {generation,creationProjectIds} = data;
  const previous = readCreationCatalog();
  const allowed = new Set(creationProjectIds);
  const stillCurrent = () => {
    const current = readOffline();
    return navigator.onLine && current?.userId===userId && current.generation===generation;
  };
  const [actor,site,visibleProjects] = await Promise.all([
    load<User>(profilePath),
    load<SiteSettingsPublic>(sitePath),
    list<Project>('/projects'),
  ]);
  if (actor.id!==userId || !stillCurrent()) return false;
  const projects = visibleProjects.filter(project=>allowed.has(project.id) && project.actions.includes('issue.create') && !project.archived);
  const actions = (actor.actions ?? []).filter(action=>action==='teams.view');
  const resources:OfflineCreationCatalog['resources'] = {
    [timeTrackingPath]:await optional(load<unknown>(timeTrackingPath).then(value=>worklogSettingsSchema.parse(value)),undefined),
  };
  const lists:OfflineCreationCatalog['lists'] = {'/projects':projects.map(projectChoice)};
  if (actions.includes('teams.view')) lists[teamsPath] = (await optional(list<TeamOption>(teamsPath),[]))
    .map(({id,name,archived})=>teamOptionSchema.parse({id,name,archived}));
  const catalog:OfflineCreationCatalog = {
    actions,timeZone:actor.timeZone,subtasks:site.features.subtasks,unassigned:site.features.unassigned,
    availableProjects:projects.map(projectChoice),resources,lists,projects:previous?.projects ?? [],
  };
  const byId = new Map(projects.map(project=>[project.id,project]));
  const selectedIds = preferred ? [preferred] : creationProjectIds.slice(0,initialProjects);
  let ready = await storeCreationCatalog(userId,generation,catalog);
  const requested = selectedIds.flatMap(id=>byId.get(id) ?? []);
  for (const project of requested) {
    if (!stillCurrent()) break;
    try {
      const current = await downloadProject(project);
      catalog.projects = [current,...catalog.projects.filter(entry=>entry.project.id!==project.id)].slice(0,savedProjects);
      ready = await storeCreationCatalog(userId,generation,catalog) || ready;
    } catch (error) {
      if (!absent(error)) throw error;
    }
  }
  return ready;
}

type Named = {id?:string;name?:string;key?:string;title?:string};
const normalize = (text:string) => text.normalize('NFC').toLowerCase();

export function creationReads(catalog:OfflineCreationCatalog, project:OfflineCreationProject, issues:readonly OfflineIssue[]) {
  const resources = {...catalog.resources,...project.resources};
  const lists = {...catalog.lists,...project.lists};
  function rows(path:string):Page<unknown> {
    const url = new URL(path,'https://offline.invalid');
    const original = new URLSearchParams(url.search);
    const params = url.searchParams;
    let entries:readonly unknown[];
    if (url.pathname==='/issues/search') {
      const parentProject = params.get('projectId');
      const level = Number(params.get('hierarchyLevel'));
      entries = issues.filter(issue=>issue.projectId && (!parentProject || issue.projectId===parentProject) && issue.hierarchyLevel===level)
        .map(({id,key,title,projectId})=>({id,key,title,projectId}));
    } else {
      params.delete('q');
      params.delete('ids');
      params.delete('limit');
      entries = Object.hasOwn(lists,url.pathname+url.search) ? lists[url.pathname+url.search]! : [];
      if (original.has('ids'))
        entries = [...entries,...(lists[url.pathname+'?status=archived'] ?? [])];
    }
    const search = normalize(original.get('q') ?? '');
    const selected = original.get('ids')?.split(',');
    const items = entries.filter(entry=>{
      const {id,name,key,title} = entry as Named;
      return (!selected || (id && selected.includes(id))) &&
        (!search || normalize([name,key,title].filter(Boolean).join(' ')).includes(search));
    });
    return {items,nextCursor:null};
  }
  return {
    async resource<T>(path:string):Promise<T> {
      if (Object.hasOwn(resources,path)) return resources[path] as T;
      if (path.includes('/versions/options?')) return rows(path) as T;
      throw new RequestError('OFFLINE_CREATION_OPTIONS',0);
    },
    async page<T>(path:string):Promise<Page<T>> {
      return rows(path) as Page<T>;
    },
  };
}
