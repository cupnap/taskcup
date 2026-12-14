import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import type { ClusterStatus } from '@taskcup/shared';
import { command } from '../../client';
import type { WebFeature } from '../../feature';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Loading, Notice, Title } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { activeNode, NodeCards } from './NodeCards';

const path = '/admin/cluster';
const poll = {interval:10_000};

function RemoveNode({nodeId,onClose,onRemoved,refreshButton}: {
  nodeId:string; onClose:()=>void; onRemoved:()=>void; refreshButton:RefObject<HTMLButtonElement|null>;
}) {
  const {t} = useText();
  const heading = useId();
  const description = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const initial = useRef<HTMLButtonElement>(null);
  const removed = useRef(false);
  const task = useTask();
  useEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    initial.current?.focus();
    return () => {
      dialog?.close();
      const target = !removed.current && opener?.isConnected ? opener : refreshButton.current;
      target?.focus({preventScroll:true});
    };
  }, [refreshButton]);
  const notice = task.error==='CONFLICT' ? 'cluster.removeActive' : task.error==='NOT_FOUND' ? 'cluster.removeMissing' : undefined;
  return <dialog ref={dialogRef} className="cluster-dialog" aria-labelledby={heading} aria-describedby={description}
    onCancel={event=>{event.preventDefault(); if (!task.busy) onClose();}}>
    <h2 id={heading}>{t('cluster.removeTitle')}</h2>
    <p id={description}>{t('cluster.removePrompt')}</p>
    <p><code>{nodeId}</code></p>
    {notice ? <p className="notice error" role="alert">{t(notice)}</p> : <Notice error={task.error}/>}
    <div className="button-row cluster-dialog-actions">
      <button className="btn" type="button" ref={initial} disabled={task.busy} onClick={onClose}>{t('workspace.cancel')}</button>
      <button className="btn danger" type="button" disabled={task.busy} onClick={()=>void task.run(async()=>{
        await command(path + '/' + nodeId,'DELETE');
        removed.current = true;
        onRemoved();
      })}>{t('cluster.remove')}</button>
    </div>
  </dialog>;
}

function Snapshot({snapshot,onRemove}: {snapshot:ClusterStatus;onRemove?:(id:string)=>void}) {
  const {t,number} = useText();
  const {nodes,database,sampledAt,leaders} = snapshot;
  const ready = nodes.filter(node=>node.state==='ready').length;
  const total = nodes.filter(activeNode).length;
  return <>
    <dl className="cluster-summary">
      <div className="panel">
        <dt>{t('cluster.readyCount')}</dt>
        <dd>{t('cluster.fraction',{ready:number(ready),total:number(total)})}</dd>
      </div>
      <div className="panel">
        <dt>{t('cluster.database')}</dt>
        <dd>{t('cluster.databaseVersion',{version:number(database.major)})}</dd>
        <dd><Badge variant={database.writable ? 'live' : 'cluster-warning'}
          text={t(database.writable ? 'cluster.writable' : 'cluster.readOnly')}/></dd>
      </div>
    </dl>
    <NodeCards nodes={nodes} sampledAt={sampledAt} leaders={leaders ?? []} onRemove={onRemove}/>
  </>;
}

function ClusterPage() {
  const {t,date} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('cluster.view');
  const mayRemove = user?.actions?.includes('cluster.manage');
  const {data,error,refresh} = useResource<ClusterStatus>(allowed ? path : null,poll);
  const [removal,setRemoval] = useState<string>();
  const [removed,setRemoved] = useState(false);
  const refreshButton = useRef<HTMLButtonElement>(null);
  return <div className="cluster-page">
    <Title title={t('cluster.title')}/>
    {allowed ? <>
      <div className="cluster-toolbar">
        <button className="btn" type="button" ref={refreshButton} onClick={refresh}><Icon name="sync"/>{t('cluster.refresh')}</button>
        {data && <time className="muted" dateTime={data.sampledAt}>{t('cluster.sampled',{at:date(data.sampledAt)})}</time>}
      </div>
      <Notice error={error} success={removed ? 'cluster.removed' : undefined}/>
      {data ? <Snapshot snapshot={data} onRemove={mayRemove ? id=>{setRemoval(id);setRemoved(false);} : undefined}/>
        : !error && <Loading/>}
      {removal && <RemoveNode nodeId={removal} refreshButton={refreshButton}
        onClose={()=>setRemoval(undefined)} onRemoved={()=>{setRemoval(undefined);setRemoved(true);refresh();}}/>}
    </> : <Notice error="FORBIDDEN"/>}
  </div>;
}

export default {
  pages:[{path:path.slice(1),element:<ClusterPage/>}],
  navigation:[{to:path,label:'cluster.title',icon:'cluster',order:66,group:'system',permission:'cluster.view'}],
} satisfies WebFeature;
