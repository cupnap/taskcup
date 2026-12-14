import {useEffect, useId, useRef, type ReactElement, type ReactNode} from 'react';
import type {ChatProvider} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {command} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';

export const chatJournalPath='/admin/chat/deliveries';

export function ChatAdminNavigation({journal=false}:{journal?:boolean}) {
  const {t}=useText();
  return <nav className="chat-admin-nav" aria-label={t('chat.title')}>
    <Link to="/admin/chat" aria-current={journal?undefined:'page'}>{t('chat.applications')}</Link>
    <Link to={chatJournalPath} aria-current={journal?'page':undefined}>{t('chat.deliveryJournal')}</Link>
  </nav>;
}

export function ProviderName({provider}: {provider:ChatProvider}) {
  const {t}=useText();
  return <span className="chat-provider"><Icon name={provider==='slack'?'broadcast':'bot'}/>{t(`chat.provider.${provider}`)}</span>;
}

export function ListState({list,retry}:{
  list:{error?:string;loaded:boolean;busy:boolean;hasMore:boolean;more:()=>void};
  retry:()=>void;
}) {
  const {t}=useText();
  return <>
    <Notice error={list.error}/>
    {list.error && <div><button className="btn" type="button" onClick={retry}>{t('workspace.retry')}</button></div>}
    {!list.loaded&&!list.error&&<Loading/>}
    {list.hasMore&&<div><button className="btn" type="button" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button></div>}
  </>;
}

export function Dialog({title,close,busy=false,children,footer,focusAfterClose}:{
  title:string;close:()=>void;busy?:boolean;children:ReactNode;footer?:ReactElement;
  focusAfterClose?:()=>HTMLElement|null;
}) {
  const {t}=useText();
  const ref=useRef<HTMLDialogElement>(null);
  const resolveFocus=useRef(focusAfterClose);
  resolveFocus.current=focusAfterClose;
  const id=useId();
  useEffect(()=>{
    const dialog=ref.current;
    const previous=document.activeElement;
    dialog?.showModal();
    dialog?.querySelector<HTMLElement>('[data-initial-focus]')?.focus();
    return ()=>{
      dialog?.close();
      requestAnimationFrame(()=>{
        const target=resolveFocus.current?.()??previous;
        if (!dialog?.open&&target instanceof HTMLElement&&target.isConnected) target.focus();
      });
    };
  },[]);
  return <dialog className="chat-dialog" data-footer={footer ? true : undefined} ref={ref} aria-labelledby={id} onCancel={event=>{
    event.preventDefault();
    if (!busy) close();
  }}>
    <header>
      <h2 id={id}>{title}</h2>
      <button type="button" className="icon-btn" aria-label={t('workspace.close')} disabled={busy} onClick={close}><Icon name="close"/></button>
    </header>
    <div className="chat-dialog-content">{children}</div>
    {footer ? <footer>{footer}</footer> : null}
  </dialog>;
}

export function DialogActions({close,busy,submit='workspace.save',dangerous=false,submitDisabled=false}:{
  close:()=>void;busy:boolean;submit?:MessageKey;dangerous?:boolean;submitDisabled?:boolean;
}) {
  const {t}=useText();
  return <div className="button-row chat-dialog-actions">
    <button type="button" className="btn" onClick={close} disabled={busy} data-initial-focus={dangerous?'':undefined}>{t('workspace.cancel')}</button>
    <button className={dangerous?'btn dangerous':'btn primary'} disabled={busy||submitDisabled}>{t(submit)}</button>
  </div>;
}

export function RemoveDialog({titleKey,prompt,path,close,removed}:{
  titleKey:MessageKey;prompt:string;path:string;close:()=>void;removed:()=>void;
}) {
  const {t}=useText();
  const task=useTask();
  return <Dialog title={t(titleKey)} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event=>{
      event.preventDefault();
      void task.run(async()=>{
        await command(path,'DELETE');
        removed();
      });
    }}>
      <p>{prompt}</p>
      <Notice error={task.error}/>
      <DialogActions close={close} busy={task.busy} submit={titleKey} dangerous/>
    </form>
  </Dialog>;
}
