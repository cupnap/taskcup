import {useId,useState} from 'react';
import {sentryBindingInputSchema,type Issue} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Dialog} from '../chat/common';
import {issueFormText,issuePath} from '../issues/api';

export function SentryIssueLink({issue}:{issue:Issue}) {
  const {t}=useText();
  const path=issuePath(issue.key)+'/incidents/sentry';
  const available=!issue.archived&&issue.actions.includes('issue.edit');
  const connections=usePages<{id:string;name:string}>(available?path:null);
  const [open,setOpen]=useState(false);
  const task=useTask();
  const formId=useId();
  if (!connections.items.length) return null;
  const close=()=>setOpen(false);
  return <section className="incident-zoom-meeting" aria-label={t('incidents.provider.sentry')}>
    <div className="issue-section-head"><h3>{t('incidents.provider.sentry')}</h3></div>
    <Notice success={task.success}/>
    <button type="button" className="btn issue-small-button" onClick={()=>setOpen(true)}>{t('incidents.sentry.link')}</button>
    {open&&<Dialog title={t('incidents.sentry.link')} close={close} busy={task.busy} footer={<div className="button-row incident-dialog-actions">
      <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
      <button type="submit" className="btn primary" form={formId} disabled={task.busy}>{t('workspace.save')}</button>
    </div>}>
      <form className="stack" id={formId} onSubmit={event=>{
        event.preventDefault();
        const values=new FormData(event.currentTarget);
        void task.run(async()=>{
          await send(path,'POST',sentryBindingInputSchema,{
            connectionId:issueFormText(values,'connectionId'),externalId:issueFormText(values,'externalId'),
          });
          close();
        },'workspace.saved');
      }}>
        <Field label={t('incidents.sentry.linkConnection')}>
          <select name="connectionId" required data-initial-focus>
            {connections.items.map(connection=><option key={connection.id} value={connection.id}>{connection.name}</option>)}
          </select>
        </Field>
        {connections.hasMore&&<div><button type="button" className="text-btn" onClick={connections.more}
          disabled={connections.busy}>{t('incidents.sentry.moreConnections')}</button></div>}
        <Input label={t('incidents.sentry.externalId')} name="externalId" pattern="[0-9]{1,30}" inputMode="numeric" maxLength={30} required/>
        {task.busy&&<Loading/>}
        <Notice error={task.error??connections.error}/>
      </form>
    </Dialog>}
  </section>;
}
