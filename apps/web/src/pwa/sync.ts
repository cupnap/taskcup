import type {OfflineLease} from '@taskcup/shared';
import {command,get,RequestError} from '../client';
import {clearOffline,draftQueuedEvent,offlineKey,readOffline,rejectOfflineAccount,settleQueuedIssue,validateOffline} from './storage';

const retryDelays = [5000,15_000,45_000,135_000,300_000];
export const interrupted = (error:unknown) => error instanceof RequestError &&
  (!error.status || error.status===408 || error.status===429 || error.status>=500);

export async function refreshOfflineLease(ids:readonly string[],accept:(lease:OfflineLease)=>boolean,recentId?:string,
  creation=!!readOffline()?.creationProjectIds):Promise<OfflineLease> {
  const params = new URLSearchParams();
  if (ids.length) params.set('issues',ids.join(','));
  if (creation) params.set('creation','1');
  const query = params.size ? '?'+params : '';
  const refresh = async () => {
    const lease = await get<OfflineLease>('/pwa/offline-lease'+query,{background:true,signal:AbortSignal.timeout(6000)});
    await validateOffline(lease,ids,()=>accept(lease),recentId);
    return lease;
  };
  // Serialize the check and write so a late response cannot restore an older snapshot from another tab.
  return navigator.locks ? navigator.locks.request(offlineKey+':refresh',refresh) : refresh();
}

async function sendQueuedIssues(userId:string,active:()=>boolean) {
  const send = async () => {
    const saved = readOffline();
    if (saved?.userId!==userId) return undefined;
    let earliest = Infinity;
    for (const {id} of saved.queued) {
      if (!active() || !navigator.onLine) return;
      const current = readOffline();
      if (current?.userId!==userId) return;
      const draft = current.queued.find(item=>item.id===id);
      if (!draft || draft.failed || draft.retry?.at===null) continue;
      if (draft.fromSnapshot && !current.creationProjectIds?.includes(draft.projectId)) {
        await settleQueuedIssue(userId,draft.id,'failed');
        continue;
      }
      if (draft.retry && draft.retry.at>Date.now()) {
        earliest = Math.min(earliest,draft.retry.at);
        continue;
      }
      try {
        await command('/pwa/projects/'+encodeURIComponent(draft.projectId)+'/drafts','POST',
          {id:draft.id,userId,issue:draft.issue},undefined,AbortSignal.timeout(15_000));
        await settleQueuedIssue(userId,draft.id,'remove');
      } catch (error) {
        if (!(error instanceof RequestError) || error.status===401) return;
        if (interrupted(error)) {
          const attempts = (draft.retry?.attempts ?? 0)+1;
          const delay = retryDelays[attempts-1];
          const at = delay===undefined ? null : Date.now()+delay;
          await settleQueuedIssue(userId,draft.id,{attempts,at});
          if (at!==null) return Math.min(earliest,at);
          continue;
        }
        await settleQueuedIssue(userId,draft.id,error.code==='OFFLINE_DRAFT_SUBMITTED' ? 'remove' : 'failed');
      }
    }
    return earliest;
  };
  return navigator.locks ? navigator.locks.request(offlineKey+':send',send) : send();
}

export function createQueueSync(update?:()=>void) {
  let timer:ReturnType<typeof setTimeout>|undefined;
  let generation = 0;
  const stop = () => {
    generation++;
    clearTimeout(timer);
  };
  const start = (userId:string,active:()=>boolean) => {
    stop();
    const attempt = generation;
    const current = () => generation===attempt && active();
    const flush = async () => {
      if (!current()) return;
      const next = await sendQueuedIssues(userId,current);
      if (!current()) return;
      update?.();
      if (next!==undefined && Number.isFinite(next))
        timer = setTimeout(()=>void flush().catch(()=>undefined),Math.max(0,next-Date.now()));
    };
    return flush();
  };
  const retryLease = (failure:number,run:()=>void) => {
    stop();
    const delay = retryDelays[failure];
    if (delay!==undefined) timer = setTimeout(run,delay);
  };
  return {start,stop,retryLease};
}

export function watchOffline(userId:string) {
  let active = true;
  let revision = 0;
  const queue = createQueueSync();
  const sync = (failures = 0) => {
    const saved = readOffline();
    if (!active || !navigator.onLine || saved?.userId!==userId) return;
    const attempt = ++revision;
    queue.stop();
    const current = () => active && attempt===revision;
    const ids = saved.issues.map(issue=>issue.id);
    void refreshOfflineLease(ids,lease => {
      if (!current()) return false;
      rejectOfflineAccount(lease.userId);
      return lease.userId===userId;
    }).then(lease => {
      if (current() && lease.userId===userId) return queue.start(userId,current);
    }).catch(error => {
      if (!current() || readOffline()?.userId!==userId) return;
      if (error instanceof RequestError && error.status===403) clearOffline();
      if (navigator.onLine && interrupted(error)) queue.retryLease(failures,()=>sync(failures+1));
    });
  };
  const disconnect = () => {
    revision++;
    queue.stop();
  };
  const reconnect = () => sync();
  window.addEventListener('online',reconnect);
  window.addEventListener('offline',disconnect);
  window.addEventListener(draftQueuedEvent,reconnect);
  sync();
  return () => {
    active = false;
    queue.stop();
    window.removeEventListener('online',reconnect);
    window.removeEventListener('offline',disconnect);
    window.removeEventListener(draftQueuedEvent,reconnect);
  };
}
