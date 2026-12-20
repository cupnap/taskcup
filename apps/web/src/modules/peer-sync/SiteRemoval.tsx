import {useState} from 'react';
import {projectSyncPending,type PeerSite,type PeerSiteRemoval,type ProjectSyncPending} from '@taskcup/shared';
import {command,RequestError} from '../../client';
import {useText} from '../../i18n';
import {Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {IssueDialog} from '../issues/common';
import {PendingWork} from './ProjectSyncProgress';

export function SiteRemoval({site,path,close,saved}:{site:PeerSite;path:string;close:()=>void;saved:()=>void}) {
  const {t,number}=useText();
  const task=useTask();
  const preview=useResource<PeerSiteRemoval>(path+'/removal');
  const [refused,setRefused]=useState<ProjectSyncPending>();
  const pending=refused??preview.data?.pending;
  const hasPending=pending && Object.values(pending).some(count=>count>0);
  function remove(force:boolean) {
    void task.run(async()=>{
      try {
        await command(path+'?version='+site.version+(force?'&force=true':''),'DELETE');
        saved();
      } catch (error) {
        if (error instanceof RequestError && error.code==='PROJECT_CUTOVER_PENDING') {
          const counts=projectSyncPending.safeParse(error.details);
          if (counts.success) setRefused(counts.data);
        }
        throw error;
      }
    });
  }
  return <IssueDialog title={t('peer-sync.removeNamed',{name:site.name})} close={()=>{if (!task.busy) close();}}>
    <p>{t('peer-sync.removePrompt',{name:site.name})}</p>
    {!preview.data && !preview.error && <Loading/>}
    {hasPending && <div role="status">
      <p>{t('peer-sync.removeStopsTransfers')}</p>
      <PendingWork counts={pending}/>
    </div>}
    {!!preview.data?.unsentIssues && <p role="status">{t('peer-sync.unsentIssues',{count:number(preview.data.unsentIssues)})}</p>}
    <Notice error={task.error??preview.error}/>
    <div className="issue-actions issue-actions-end">
      <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
      {task.error==='PEER_SITE_STALE'
        ? <button className="btn primary" type="button" onClick={saved}>{t('peer-sync.reload')}</button>
        : <>
          <button className="btn issue-delete-button" type="button" disabled={task.busy} onClick={()=>remove(false)}>{t('issues.remove')}</button>
          {hasPending && preview.data?.canForce && <button className="btn issue-delete-button" type="button"
            disabled={task.busy} onClick={()=>remove(true)}>{t('peer-sync.forceRemove')}</button>}
        </>}
    </div>
  </IssueDialog>;
}
