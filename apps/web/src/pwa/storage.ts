import type {Action,ChecklistTemplate,EditorRenderer,IssueOptions,NewIssue,OfflineIssue,OfflineLease,Project} from '@taskcup/shared';

export const offlineKey = 'taskcup.offline.v1';
export const offlineGenerationKey = 'taskcup.offline-generation.v1';
export const sessionEndedKey = 'taskcup.session-ended.v1';
export const draftQueuedEvent = 'taskcup:offline-draft-queued';
export const creationCatalogKey = 'taskcup.offline-create.v1';
const maximumIssues = 20;
const maximumDrafts = 20;
const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
export type OfflineDraft = {id:string; title:string; description:string};
type IssuePreview = {project:string;type:string;priority?:string;status?:string};
type QueueRetry = {attempts:number;at:number|null};
export type QueuedIssue = {id:string;projectId:string;issue:NewIssue;preview?:IssuePreview;failed?:true;retry?:QueueRetry;fromSnapshot?:true};
type OfflineData = {
  userId:string; expiresAt:number; language:OfflineLease['language']; theme:OfflineLease['theme'];
  issues:OfflineIssue[]; drafts:OfflineDraft[]; queued:QueuedIssue[]; generation:string|null;
  creationProjectIds?:string[];
};
export type OfflineCreationProject = {
  project:Pick<Project,'id'|'key'|'name'|'actions'>;
  options:IssueOptions;
  renderer:EditorRenderer;
  templates:ChecklistTemplate[];
  resources:Record<string,unknown>;
  lists:Record<string,unknown[]>;
};
export type OfflineCreationCatalog = {
  actions:Action[];
  timeZone?:string;
  subtasks:boolean;
  unassigned:boolean;
  availableProjects:Pick<Project,'id'|'key'|'name'>[];
  resources:Record<string,unknown>;
  lists:Record<string,unknown[]>;
  projects:OfflineCreationProject[];
};

export function offlineGeneration() {
  try { return localStorage.getItem(offlineGenerationKey); }
  catch { return undefined; }
}

function removeIfCurrent(raw:string) {
  if (localStorage.getItem(offlineKey)===raw) localStorage.removeItem(offlineKey);
}

export function readOffline():OfflineData | undefined {
  try {
    const raw = localStorage.getItem(offlineKey);
    if (raw === null) return;
    const saved = JSON.parse(raw) as OfflineData;
    const generation = saved.generation ?? null;
    if (generation!==offlineGeneration() || !uuid.test(saved.userId) || !Number.isFinite(saved.expiresAt) || saved.expiresAt <= Date.now() ||
      !Array.isArray(saved.issues) || !Array.isArray(saved.drafts)) {
      removeIfCurrent(raw);
      return;
    }
    return {...saved,generation,queued:Array.isArray(saved.queued) ? saved.queued : []};
  } catch {
    return undefined;
  }
}

function store(data:OfflineData) {
  try {
    if (data.generation!==offlineGeneration()) return false;
    const raw = JSON.stringify(data);
    localStorage.setItem(offlineKey,raw);
    if (data.generation===offlineGeneration()) return true;
    removeIfCurrent(raw);
    return false;
  } catch {
    return false;
  }
}

export function clearOffline() {
  try {
    // A generation change also invalidates a write that finishes in a stale tab after this removal.
    const generation = globalThis.crypto?.randomUUID?.() ?? String(Date.now())+Math.random();
    try { localStorage.setItem(offlineGenerationKey,generation); }
    catch {
      localStorage.removeItem(offlineKey);
      localStorage.setItem(offlineGenerationKey,generation);
    }
    localStorage.removeItem(offlineKey);
    localStorage.removeItem(creationCatalogKey);
  } catch {
    // Browser storage can be disabled.
  }
}

function mutate<T>(change:()=>T):Promise<T> {
  const locks = typeof navigator==='undefined' ? undefined : navigator.locks;
  return locks ? locks.request(offlineKey,change) : Promise.resolve(change());
}

export function rejectOfflineAccount(userId:string) {
  const previous = readOffline();
  if (previous && previous.userId!==userId) clearOffline();
}

export function allowOffline(lease:OfflineLease,generation:ReturnType<typeof offlineGeneration>,stillSignedIn:()=>boolean) {
  return mutate(() => {
    const expiresAt = Date.parse(lease.expiresAt ?? '');
    if (!stillSignedIn() || generation===undefined || !Number.isFinite(expiresAt) || expiresAt<=Date.now()) return false;
    const previous = readOffline();
    return store({
      userId:lease.userId,expiresAt,language:lease.language,theme:lease.theme,generation,
      issues:previous?.userId===lease.userId ? previous.issues : [],
      drafts:previous?.userId===lease.userId ? previous.drafts : [],
      queued:previous?.userId===lease.userId ? previous.queued : [],
      creationProjectIds:lease.creationProjectIds ?? (previous?.userId===lease.userId ? previous.creationProjectIds : undefined),
    });
  });
}

export function validateOffline(lease:OfflineLease,checked:readonly string[],accept:()=>boolean,recentId?:string) {
  return mutate(() => {
    if (!accept()) return;
    const previous = readOffline();
    if (!previous || previous.userId!==lease.userId) return;
    const expiresAt = Date.parse(lease.expiresAt ?? '');
    if (!Number.isFinite(expiresAt) || expiresAt<=Date.now()) {
      clearOffline();
      return;
    }
    const refreshed = new Map((lease.issues ?? []).map(issue=>[issue.id,issue]));
    const issues = previous.issues.flatMap(issue => {
      const current = refreshed.get(issue.id);
      return current ? [current] : checked.includes(issue.id) && !lease.issueIds.includes(issue.id) ? [] : [issue];
    });
    const recent = recentId ? refreshed.get(recentId) : undefined;
    const updated = recent ? [recent,...issues.filter(item=>item.id!==recent.id)].slice(0,maximumIssues) : issues;
    const creationProjectIds = lease.creationProjectIds ?? previous.creationProjectIds;
    const data = {...previous,expiresAt,language:lease.language,theme:lease.theme,issues:updated,creationProjectIds};
    if (!store(data) || !lease.creationProjectIds) return;
    const allowed = new Set(lease.creationProjectIds);
    if (previous.creationProjectIds?.some(id=>!allowed.has(id))) {
      const catalog = readCreationCatalog();
      if (catalog) persistCreationCatalog(data,catalog);
    }
  });
}

export function readCreationCatalog():OfflineCreationCatalog | undefined {
  const data = readOffline();
  try {
    const raw = localStorage.getItem(creationCatalogKey);
    if (!raw) return;
    const saved = JSON.parse(raw) as {userId:string;generation:string|null;catalog:OfflineCreationCatalog};
    if (!data || saved.userId!==data.userId || saved.generation!==data.generation) {
      if (localStorage.getItem(creationCatalogKey)===raw) localStorage.removeItem(creationCatalogKey);
      return;
    }
    const allowed = new Set(data.creationProjectIds ?? []);
    const availableProjects = saved.catalog.availableProjects.filter(({id}) => allowed.has(id));
    const projects = saved.catalog.projects.filter(({project})=>allowed.has(project.id));
    return {...saved.catalog,projects,availableProjects,lists:{...saved.catalog.lists,'/projects':availableProjects}};
  } catch {
    return undefined;
  }
}

function persistCreationCatalog(data:OfflineData,catalog:OfflineCreationCatalog) {
  const {userId,generation} = data;
  const allowed = new Set(data.creationProjectIds ?? []);
  const projects = catalog.projects.filter(({project})=>allowed.has(project.id));
  const availableProjects = catalog.availableProjects.filter(({id})=>allowed.has(id));
  const lists = {...catalog.lists,'/projects':availableProjects};
  try {
    for (;;) {
      const raw = JSON.stringify({userId,generation,catalog:{...catalog,projects,availableProjects,lists}});
      if (raw.length<=1_500_000) {
        localStorage.setItem(creationCatalogKey,raw);
        if (generation===offlineGeneration()) return true;
        if (localStorage.getItem(creationCatalogKey)===raw) localStorage.removeItem(creationCatalogKey);
        return false;
      }
      if (!projects.pop()) break;
    }
  } catch { /* The existing catalog remains usable if the quota is reached. */ }
  return false;
}

export function storeCreationCatalog(userId:string,generation:string|null,catalog:OfflineCreationCatalog) {
  return mutate(() => {
    const data = readOffline();
    return data?.userId===userId && data.generation===generation && persistCreationCatalog(data,catalog);
  });
}

export function forgetOfflineIssue(userId:string,key:string) {
  return mutate(() => {
    const saved = readOffline();
    if (saved?.userId===userId && saved.issues.some(item=>item.key===key))
      store({...saved,issues:saved.issues.filter(item=>item.key!==key)});
  });
}

export function saveOfflineDraft(userId:string,draft:OfflineDraft) {
  return mutate(() => {
    const saved = readOffline();
    if (saved?.userId!==userId) return false;
    const others = saved.drafts.filter(item=>item.id!==draft.id);
    if (others.length+saved.queued.length>=maximumDrafts) return false;
    return store({...saved,drafts:[...others,draft]});
  });
}

export async function queueOfflineIssue(userId:string,draft:QueuedIssue,fromSnapshot=false) {
  const saved = await mutate(() => {
    const data = readOffline();
    if (data?.userId!==userId || fromSnapshot && !data.creationProjectIds?.includes(draft.projectId)) return false;
    if (data.queued.some(item=>item.id===draft.id)) return true;
    const drafts = data.drafts.filter(item=>item.id!==draft.id);
    if (drafts.length+data.queued.length>=maximumDrafts) return false;
    return store({...data,drafts,queued:[...data.queued,fromSnapshot ? {...draft,fromSnapshot:true} : draft]});
  });
  if (saved) window.dispatchEvent(new Event(draftQueuedEvent));
  return saved;
}

export function settleQueuedIssue(userId:string,id:string,result:'remove'|'failed'|'retry'|QueueRetry) {
  return mutate(() => {
    const data = readOffline();
    if (data?.userId!==userId || !data.queued.some(draft=>draft.id===id)) return;
    const queued = data.queued.flatMap(draft => {
      if (draft.id!==id) return [draft];
      if (result==='remove') return [];
      if (result==='failed') return [{...draft,failed:true as const,preview:undefined,retry:undefined}];
      if (result==='retry') return [{...draft,failed:undefined,retry:undefined}];
      return [{...draft,retry:result}];
    });
    store({...data,queued});
  });
}

export function offlineDraft(userId:string,id:string) {
  const saved = readOffline();
  return saved?.userId===userId ? saved.drafts.find(item=>item.id===id) : undefined;
}

export function forgetOfflineDraft(userId:string,id:string) {
  return mutate(() => {
    const saved = readOffline();
    if (saved?.userId!==userId) return;
    store({...saved,drafts:saved.drafts.filter(item=>item.id!==id)});
  });
}
