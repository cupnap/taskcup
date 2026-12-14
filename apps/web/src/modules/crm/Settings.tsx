import {useState} from 'react';
import {Link,useOutletContext} from 'react-router-dom';
import {
  crmImportInputSchema,crmRetryInputSchema,type CrmConnection,type CrmImport,type CrmWaitingDelivery,type Project,
} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {Badge,EmptyState,Input,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog,DialogActions,ListState} from '../chat/common';
import {issueFormText,issuePage} from '../issues/api';
import {ConnectionEditor} from './ConnectionEditor';
import {ConnectionConflict} from './ConnectionConflict';

type Overlay={kind:'create'}|{kind:'edit'|'remove'|'import';connection:CrmConnection};
const importPolling={interval:1500,until:(page:{items:CrmImport[]}|undefined)=>Boolean(page&&!page.items.some(item=>item.state==='pending'))};

export function CrmSettings() {
  const {base,project}=useOutletContext<{base:string;project:Project}>();
  if (!(project.readActions??project.actions).includes('crm.manage')) return <Notice error="FORBIDDEN"/>;
  return <Connections key={project.id} path={base+'/crm'} project={project}/>;
}

function Connections({path,project}:{path:string;project:Project}) {
  const {t}=useText();
  const [revision,setRevision]=useState(0);
  const [overlay,setOverlay]=useState<Overlay>();
  const connectionPath=path+'/connections';
  const connections=usePages<CrmConnection>(connectionPath,revision);
  const imports=usePages<CrmImport>(path+'/imports',revision,{polling:importPolling});
  const writable=!project.archived&&project.actions.includes('crm.manage');
  const close=()=>setOverlay(undefined);
  const refresh=()=>setRevision(old=>old+1);
  const complete=()=>{close();refresh();};
  const selected=overlay&&'connection' in overlay?overlay.connection:undefined;
  return <section className="crm-settings">
    <div className="page-heading">
      <h2>{t('crm.title')}</h2>
      {writable&&<button type="button" className="btn primary" onClick={()=>setOverlay({kind:'create'})}>
        <Icon name="plus"/>{t('crm.add')}
      </button>}
    </div>
    <p className="muted">{t('crm.subtitle')}</p>
    {connections.loaded&&!connections.items.length&&!connections.error&&
      <EmptyState icon="link" title={t('crm.none')} hint={t('crm.noneHint')}/>}
    {connections.items.length>0&&<ul className="panel crm-list" aria-label={t('crm.connections')}>
      {connections.items.map(connection=><li key={connection.id} className="crm-row">
        <div className="crm-row-copy">
          <h3>{connection.name}</h3>
          <div className="button-row">
            <span className="muted">{t(`crm.provider.${connection.provider}`)}</span>
            <Badge variant={connection.enabled?'live':''} text={t(connection.enabled?'crm.enabled':'crm.disabled')}/>
            {connection.authorization==='required'
              ?<Badge variant="" text={t('crm.reconnect')}/>
              :connection.credentialConfigured&&<span className="muted">{t('crm.configured')}</span>}
          </div>
        </div>
        {writable&&<div className="button-row crm-row-actions">
          <button type="button" className="btn"
            disabled={!connection.enabled||!connection.credentialConfigured||connection.authorization==='required'}
            onClick={()=>setOverlay({kind:'import',connection})}>{t('crm.import')}</button>
          <button type="button" className="btn" onClick={()=>setOverlay({kind:'edit',connection})}>{t('crm.edit')}</button>
          <button type="button" className="text-btn danger" onClick={()=>setOverlay({kind:'remove',connection})}>{t('crm.remove')}</button>
        </div>}
      </li>)}
    </ul>}
    <ListState list={connections} retry={refresh}/>
    <section className="crm-imports" aria-label={t('crm.imports')}>
      <div className="page-heading">
        <h3>{t('crm.imports')}</h3>
        <button type="button" className="btn" onClick={refresh}>{t('crm.reload')}</button>
      </div>
      {imports.loaded&&!imports.items.length&&!imports.error&&
        <EmptyState icon="link" title={t('crm.emptyImports')} hint={t('crm.emptyImportsHint')}/>}
      {imports.items.length>0&&<ul className="panel crm-list">
        {imports.items.map(item=><li className="crm-row" key={item.id}>
          <span className="crm-row-copy">{t(`crm.provider.${item.provider}`)} <span className="mono">{item.recordId}</span></span>
          <div className="button-row crm-row-actions">
            <Badge variant={item.state==='linked'&&!item.remoteMissing?'live':''}
              text={t(item.remoteMissing?'crm.state.source-missing':`crm.state.${item.state}`)}/>
            {item.issueKey&&<Link to={issuePage(item.issueKey)}>{item.issueKey}</Link>}
          </div>
        </li>)}
      </ul>}
      <ListState list={imports} retry={refresh}/>
    </section>
    {writable&&<WaitingDeliveries path={path} revision={revision} refresh={refresh}/>}
    {(overlay?.kind==='create'||overlay?.kind==='edit')&&<ConnectionEditor key={selected?.id??'new'}
      path={connectionPath} projectId={project.id} connection={selected} close={close} complete={complete}/>}
    {overlay?.kind==='import'&&<ImportDialog path={connectionPath} connection={overlay.connection} close={close} complete={complete}/>}
    {overlay?.kind==='remove'&&<RemoveDialog path={connectionPath} connection={overlay.connection} close={close} complete={complete}/>}
  </section>;
}

function WaitingDeliveries({path,revision,refresh}:{path:string;revision:number;refresh:()=>void}) {
  const {t,date,number}=useText();
  const waiting=usePages<CrmWaitingDelivery>(path+'/deliveries',revision);
  const task=useTask();
  const retry=(ids?:string[])=>void task.run(async()=>{
    await send(path+'/deliveries/retry','POST',crmRetryInputSchema,ids?{ids}:{});
    refresh();
  });
  if (waiting.loaded&&!waiting.items.length&&!waiting.error) return null;
  return <section className="crm-imports" aria-label={t('crm.waiting')}>
    <div className="page-heading">
      <h3>{t('crm.waiting')}</h3>
      {waiting.items.length>0&&<button type="button" className="btn" disabled={task.busy} onClick={()=>retry()}>{t('crm.retryAll')}</button>}
    </div>
    <p className="muted">{t('crm.waitingHint')}</p>
    <Notice error={task.error}/>
    {waiting.items.length>0&&<ul className="panel crm-list">
      {waiting.items.map(item=><li className="crm-row" key={item.id}>
        <span className="crm-row-copy">
          {t('crm.deliveryLine',{kind:t(`crm.delivery.${item.kind}`),provider:t(`crm.provider.${item.provider}`)})}
          {' '}<span className="mono">{item.recordId}</span>{' '}
          <span className="muted">{t('crm.nextAttempt',{time:date(item.nextAttemptAt),attempts:number(item.attempts)})}</span>{' '}
          {item.lastError&&<span className="muted mono">{t('crm.lastError',{code:item.lastError})}</span>}
        </span>
        <div className="button-row crm-row-actions">
          <button type="button" className="btn" disabled={task.busy} onClick={()=>retry([item.id])}>{t('crm.retry')}</button>
        </div>
      </li>)}
    </ul>}
    <ListState list={waiting} retry={refresh}/>
  </section>;
}

type DialogProps={path:string;connection:CrmConnection;close:()=>void;complete:()=>void};
function ImportDialog({path,connection,close,complete}:DialogProps) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t('crm.import')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      const form=new FormData(event.currentTarget);
      const recordId=issueFormText(form,'recordId');
      const issueKey=issueFormText(form,'issueKey').trim()||undefined;
      void task.run(async()=>{
        await send(path+'/'+connection.id+'/imports','POST',crmImportInputSchema,{recordId,issueKey});
        complete();
      });
    }}>
      <p>{t('crm.importPrompt',{name:connection.name})}</p>
      <Input dir="ltr" label={t('crm.recordId')} name="recordId" maxLength={32} required autoComplete="off" data-initial-focus/>
      <Input dir="ltr" label={t('crm.issueKey')} name="issueKey" hint="crm.issueKeyHint" maxLength={266} autoComplete="off"/>
      <Notice error={task.error}/>
      <DialogActions close={close} busy={task.busy} submit="crm.import"/>
    </form>
  </Dialog>;
}

function RemoveDialog({path,connection,close,complete}:DialogProps) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t('crm.remove')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      if (task.error==='CONFLICT') return;
      void task.run(async()=>{
        await command(path+'/'+connection.id+'?version='+connection.version,'DELETE');
        complete();
      });
    }}>
      <p>{t('crm.removePrompt',{name:connection.name})}</p>
      <ConnectionConflict error={task.error} reload={complete}/>
      <DialogActions close={close} busy={task.busy} submit="crm.remove" dangerous submitDisabled={task.error==='CONFLICT'}/>
    </form>
  </Dialog>;
}
