import {useRef,useState,type MouseEvent} from 'react';
import {useOutletContext} from 'react-router-dom';
import type {IncidentConnection,Project} from '@taskcup/shared';
import {command} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {Badge,EmptyState,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {Dialog,ListState} from '../chat/common';
import {ConnectionEditor,ConnectionError} from './ConnectionEditor';
import {DeliverySetup} from './DeliverySetup';

type Overlay={kind:'create'}|{kind:'edit'|'setup'|'remove';item:IncidentConnection};

export function IncidentSettings() {
  const {base,project}=useOutletContext<{base:string;project:Project}>();
  if (!(project.readActions??project.actions).includes('incidents.manage')) return <Notice error="FORBIDDEN"/>;
  return <Connections key={project.id} path={base+'/incidents/connections'} project={project}/>;
}

function Connections({path,project}:{path:string;project:Project}) {
  const {t}=useText();
  const [revision,setRevision]=useState(0);
  const [overlay,setOverlay]=useState<Overlay>();
  const [success,setSuccess]=useState<MessageKey>();
  const add=useRef<HTMLButtonElement>(null);
  const list=usePages<IncidentConnection>(path,revision);
  const refresh=()=>setRevision(value=>value+1);
  const close=()=>setOverlay(undefined);
  const reload=(message?:MessageKey)=>{
    setSuccess(message);
    close();
    refresh();
    requestAnimationFrame(()=>add.current?.focus());
  };
  const writable=!project.archived&&project.actions.includes('incidents.manage');
  const open=(event:MouseEvent<HTMLButtonElement>,next:Overlay)=>{
    event.currentTarget.focus();
    setSuccess(undefined);
    setOverlay(next);
  };
  return <section className="incident-settings">
    <div className="page-heading">
      <h2>{t('incidents.title')}</h2>
      {writable&&<button ref={add} className="btn primary" type="button" onClick={event=>open(event,{kind:'create'})}>
        <Icon name="plus"/>{t('incidents.add')}
      </button>}
    </div>
    <p className="muted">{t('incidents.intro')}</p>
    <Notice success={success}/>
    {list.loaded&&!list.items.length&&!list.error&&
      <EmptyState icon="bell" title={t('incidents.empty')} hint={t('incidents.emptyHint')}/>}
    {list.items.length>0&&<ul className="panel incident-connections">
      {list.items.map(item=><li className="incident-connection" key={item.id}>
        <div className="incident-connection-details">
          <h3>{item.name}</h3>
          <div className="button-row">
            <span className="muted">{t(`incidents.provider.${item.provider}`)}</span>
            <Badge text={t(item.enabled?'incidents.enabled':'incidents.disabled')} variant={item.enabled?'live':''}/>
          </div>
        </div>
        <div className="button-row incident-connection-actions">
          <button className="btn" type="button" aria-label={t('incidents.setupNamed',{name:item.name})}
            onClick={event=>open(event,{kind:'setup',item})}>{t('incidents.setup')}</button>
          {writable&&<>
            <button className="btn" type="button" aria-label={t('incidents.editNamed',{name:item.name})}
              onClick={event=>open(event,{kind:'edit',item})}>{t('incidents.edit')}</button>
            <button className="text-btn danger" type="button" aria-label={t('incidents.removeNamed',{name:item.name})}
              onClick={event=>open(event,{kind:'remove',item})}>{t('incidents.remove')}</button>
          </>}
        </div>
      </li>)}
    </ul>}
    <ListState list={list} retry={refresh}/>
    {overlay?.kind==='setup'&&<DeliverySetup item={overlay.item} close={close}/>}
    {writable&&(overlay?.kind==='create'||overlay?.kind==='edit')&&
      <ConnectionEditor key={overlay.kind==='edit'?overlay.item.id:'new'} path={path} projectId={project.id}
        current={overlay.kind==='edit'?overlay.item:undefined} close={close} reload={reload} saved={()=>reload('incidents.saved')}/>}
    {writable&&overlay?.kind==='remove'&&<RemoveConnection path={path} item={overlay.item} close={close}
      reload={reload} removed={()=>reload('incidents.removed')}/>}
  </section>;
}

function RemoveConnection({path,item,close,reload,removed}:{
  path:string;item:IncidentConnection;close:()=>void;reload:()=>void;removed:()=>void;
}) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t('incidents.remove')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      if (task.busy||task.error==='CONFLICT') return;
      void task.run(async()=>{
        const query=new URLSearchParams({version:String(item.version)});
        await command(path+'/'+item.id+'?'+query,'DELETE');
        removed();
      });
    }}>
      <p>{t('incidents.removePrompt',{name:item.name})}</p>
      <ConnectionError error={task.error} reload={reload}/>
      <div className="button-row incident-dialog-actions">
        <button className="btn" type="button" onClick={close} disabled={task.busy} data-initial-focus>{t('workspace.cancel')}</button>
        <button className="btn incident-remove" type="submit" disabled={task.busy||task.error==='CONFLICT'}>{t('incidents.remove')}</button>
      </div>
    </form>
  </Dialog>;
}
