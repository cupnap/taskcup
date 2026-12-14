import {useRef,useState,type FormEvent} from 'react';
import {peerSyncCardBindingInput,type Issue,type Page,type PeerSite,type PeerSyncCardBinding} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Badge,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {issueFormText,issuePath} from '../issues/api';
import {IssueDialog,More} from '../issues/common';

const bindingPolling={interval:3000,until:(page:Page<PeerSyncCardBinding>|undefined)=>!page?.items.some(item=>item.state==='pending')};

export function IssuePeerBinding({issue,version}:{issue:Issue;version:number}) {
  const {t}=useText();
  const [dialog,open]=useState(false);
  const [revision,refresh]=useState(0);
  const button=useRef<HTMLButtonElement>(null);
  const canEdit=!issue.archived && issue.actions.includes('issue.edit') && issue.actions.includes('peer-sync.view');
  const pairs=usePages<PeerSyncCardBinding>(issuePath(issue.key)+'/peer-site-sync/bindings',version+revision,{
    polling:bindingPolling,
  });
  const sites='/projects/'+encodeURIComponent(issue.projectId)+'/peer-sites';
  const choices=usePages<PeerSite>(canEdit?sites+'/available':null,version);
  function close() {
    open(false);
    requestAnimationFrame(()=>button.current?.focus());
  }
  if (!pairs.items.length && !choices.items.length) return null;
  return <section className="issue-section" aria-label={t('peer-sync.pairs')}>
    <header className="issue-section-head">
      <h3>{t('peer-sync.pairs')}</h3>
      {canEdit&&choices.items.length>0&&<button type="button" className="btn issue-small-button" ref={button}
        onClick={()=>open(true)}>{t('peer-sync.pair')}</button>}
    </header>
    <Notice error={pairs.error}/>
    {pairs.items.length>0&&<ul className="peer-sites-list">
      {pairs.items.map(pair=><li className="peer-sites-row" key={pair.id}>
        <div className="peer-sites-description">
          <strong>{pair.siteName}</strong>
          {pair.remoteKey&&<span>{pair.remoteKey}</span>}
          {pair.remoteReporter&&<span className="muted">{t('peer-sync.remoteReporter',{name:pair.remoteReporter})}</span>}
        </div>
        <Badge text={t(`peer-sync.job.${pair.state}`)}/>
      </li>)}
    </ul>}
    {pairs.hasMore&&<More busy={pairs.busy} more={pairs.more}/>}
    {dialog&&<PairEditor issue={issue} choices={choices} close={close} saved={()=>{
      refresh(value=>value+1);
      close();
    }}/>}
  </section>;
}

function PairEditor({issue,choices,close,saved}:{
  issue:Issue;choices:ReturnType<typeof usePages<PeerSite>>;close:()=>void;saved:()=>void;
}) {
  const {t}=useText();
  const [create,setCreate]=useState(false);
  const task=useTask();
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const site=issueFormText(form,'site');
    if (!site || task.busy) return;
    void task.run(async()=>{
      await send(issuePath(issue.key)+'/peer-site-sync/bindings','POST',peerSyncCardBindingInput,{
        siteId:site,...create?{createRemote:true}:{remoteKey:issueFormText(form,'remoteKey')},
      });
      saved();
    });
  }
  return <IssueDialog title={t('peer-sync.pair')} close={close}>
    <form className="peer-sites-form" onSubmit={submit}>
      {!choices.loaded&&!choices.error&&<Loading/>}
      <Field label={t('peer-sync.site')}>
        <select name="site" required defaultValue="">
          <option value="">{t('peer-sync.choose')}</option>
          {choices.items.map(site=><option key={site.id} value={site.id}>{site.name}</option>)}
        </select>
      </Field>
      {choices.hasMore&&<More busy={choices.busy} more={choices.more}/>}
      <label className="peer-sync-toggle">
        <input type="checkbox" checked={create} onChange={event=>setCreate(event.target.checked)}/>
        {t('peer-sync.createRemote')}
      </label>
      {!create&&<Input dir="ltr" name="remoteKey" label={t('peer-sync.remoteKey')} required/>}
      <Notice error={choices.error??task.error}/>
      <div className="issue-actions issue-actions-end">
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button className="btn primary" type="submit" disabled={task.busy}>{t(create?'peer-sync.createRemote':'peer-sync.pair')}</button>
      </div>
    </form>
  </IssueDialog>;
}
