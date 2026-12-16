import {useState,type FormEvent} from 'react';
import {peerSyncConfigInput,type PeerSite,type PeerSyncConfig,type PeerSyncConfigResult} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {IssueDialog} from '../issues/common';
import {readSiteCredential,SiteCredentials} from './SiteCredentials';

const polling={interval:1500,until:(reply:PeerSyncConfigResult|undefined)=>reply?.configuration?.authorization!=='pending'};

export function ProjectSyncSetup({site,path,close,ready}:{site:PeerSite;path:string;close:()=>void;ready:()=>void}) {
  const {t}=useText();
  const result=useResource<PeerSyncConfigResult>(path,polling);
  const task=useTask();
  const [saved,setSaved]=useState<PeerSyncConfig>();
  const config=result.data?.configuration;
  const current=saved&&(!config||saved.version>config.version)?saved:config??null;
  function save(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const credential=readSiteCredential(new FormData(event.currentTarget));
    void task.run(async()=>{
      if (!credential&&current?.authorization==='configured') {ready();return;}
      const next=await send<PeerSyncConfig>(path,'PUT',peerSyncConfigInput,{version:current?.version??0,credential,
        actorId:current?.actorId??null,enabled:current?.enabled??false,syncComments:current?.syncComments??false,
        syncWorklogs:current?.syncWorklogs??false,syncAttachments:current?.syncAttachments??false,
        statuses:current?.statuses??[],priorities:current?.priorities??[]});
      if (next.authorization==='configured') ready();
      else {setSaved(next);result.refresh();}
    });
  }
  return <IssueDialog title={site.name} close={close}>
    <form className="peer-sites-form" onSubmit={save}>
      <p className="muted">{t('peer-sync.previewHelp')}</p>
      {!result.data&&!result.error&&<Loading/>}
      <Notice error={result.error??task.error}/>
      {result.error&&<button className="btn" type="button" onClick={result.refresh}>{t('workspace.retry')}</button>}
      {result.data&&<>
        <SiteCredentials key={current?.version??0} busy={task.busy} site={site} path={path} config={current}
          redirectUri={current?.redirectUri??result.data.redirectUri}/>
        <div className="issue-actions issue-actions-end">
          <button type="submit" className="btn primary" disabled={task.busy}>{t(current?.authorization==='configured'?'bulk.next':'issues.save')}</button>
        </div>
      </>}
    </form>
  </IssueDialog>;
}
