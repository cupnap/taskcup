import {useId,useState} from 'react';
import {
  crmConnectionEditSchema,crmConnectionInputSchema,crmProviderSchema,type CrmConnection,type CrmCredential,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Dialog} from '../chat/common';
import {issueFormText,projectPath,useIssueOptions} from '../issues/api';
import {ConnectionConflict} from './ConnectionConflict';

const categories=['todo','in_progress','done'] as const;
type Mode=CrmCredential['kind']|'keep';

function credential(form:FormData,mode:Mode):CrmCredential|undefined {
  const text=(key:string)=>issueFormText(form,key);
  switch(mode) {
    case 'keep':return undefined;
    case 'token':return {kind:mode,token:text('token')};
    case 'zendesk-token':return {kind:mode,email:text('zendeskEmail'),token:text('token')};
    case 'oauth':return {kind:mode,clientId:text('clientId'),clientSecret:text('clientSecret'),
      ...(text('refreshToken')&&{refreshToken:text('refreshToken')})};
  }
}

export function ConnectionEditor({path,projectId,connection,close,complete}:{
  path:string;projectId:string;connection?:CrmConnection;close:()=>void;complete:()=>void;
}) {
  const {t}=useText();
  const task=useTask();
  const formId=useId();
  const options=useIssueOptions(projectId);
  const [provider,setProvider]=useState(connection?.provider??'salesforce');
  const [mode,setMode]=useState<Mode>(connection?'keep':'token');
  const [baseUrl,setBaseUrl]=useState(connection?.baseUrl??'');
  const [typeId,setTypeId]=useState(connection?.typeId??'');
  const [enabled,setEnabled]=useState(connection?.enabled??true);
  const types=options.data?.types.filter(type=>!type.subtask)??[];
  const footer=<div className="button-row chat-dialog-actions">
    <button type="button" className="btn" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
    <button type="submit" className="btn primary" form={formId}
      disabled={task.busy||!options.data||task.error==='CONFLICT'}>{t('workspace.save')}</button>
  </div>;
  return <Dialog title={t(connection?'crm.edit':'crm.add')} close={close} busy={task.busy} footer={footer}>
    <form id={formId} className="stack crm-editor" onSubmit={event=>{
      event.preventDefault();
      if (task.busy||task.error==='CONFLICT') return;
      const form=new FormData(event.currentTarget);
      const text=(key:string)=>issueFormText(form,key);
      const auth=credential(form,mode);
      const actorId=text('actorId');
      const webhookSecret=text('webhookSecret')||undefined;
      const fields={name:text('name'),exportComments:form.has('comments'),importChanges:form.has('feedback'),webhookSecret,
        statusMap:Object.fromEntries(categories.flatMap(category=>text(category).trim()?[[category,text(category)]]:[]))};
      void task.run(async()=>{
        if (connection) {
          await send(path+'/'+connection.id,'PATCH',crmConnectionEditSchema,{
            ...fields,enabled,version:connection.version,credential:auth,
            ...(actorId&&actorId!==connection.actorId&&{actorId}),
            ...(typeId&&typeId!==connection.typeId&&{typeId}),
          });
        } else {
          await send(path,'POST',crmConnectionInputSchema,{
            ...fields,provider,baseUrl,actorId,typeId,credential:auth,portalId:text('portalId')||undefined,
          });
        }
        complete();
      });
    }}>
      <fieldset className="stack crm-fields" disabled={task.busy}>
        <div className="crm-columns">
          <Input label={t('crm.name')} name="name" required maxLength={120} defaultValue={connection?.name} data-initial-focus/>
          <Field label={t('crm.provider')}>
            <select value={provider} disabled={!!connection} onChange={event=>{
              const next=crmProviderSchema.parse(event.currentTarget.value);
              if (next!=='zendesk'&&mode==='zendesk-token') setMode('token');
              setProvider(next);
              setBaseUrl(next==='hubspot'?'https://api.hubapi.com':'');
            }}>
              {crmProviderSchema.options.map(item=><option key={item} value={item}>{t(`crm.provider.${item}`)}</option>)}
            </select>
          </Field>
        </div>
        <Input label={t('crm.baseUrl')} name="baseUrl" type="url" required maxLength={2048}
          value={baseUrl} readOnly={!!connection} onChange={event=>setBaseUrl(event.target.value)} spellCheck={false}/>
        {provider==='hubspot'&&<Input dir="ltr" label={t('crm.portalId')} name="portalId" inputMode="numeric" pattern="[1-9][0-9]*"
          defaultValue={connection?.portalId??''} readOnly={!!connection} maxLength={19} required/>}
        <AccountField projectId={projectId} initial={connection?.actorId??''} required={enabled}/>
        <Field label={t('crm.type')}>
          <select required={enabled} disabled={!options.data} value={typeId} onChange={event=>setTypeId(event.target.value)}>
            <option value="">{t('crm.choose')}</option>
            {typeId&&!types.some(type=>type.id===typeId)&&<option value={typeId}>{t('crm.type')}</option>}
            {types.map(type=><option key={type.id} value={type.id}>{type.name}</option>)}
          </select>
        </Field>
        {!options.data&&!options.error&&<Loading/>}
        <Notice error={options.error}/>
        {options.error&&<div><button type="button" className="btn" onClick={options.refresh}>{t('workspace.retry')}</button></div>}
        {connection&&<label className="crm-check"><input type="checkbox" checked={enabled}
          onChange={event=>setEnabled(event.target.checked)}/>{t('crm.enabled')}</label>}
      </fieldset>
      <fieldset className="stack crm-fieldset" disabled={task.busy}>
        <legend>{t('crm.credentials')}</legend>
        <Field label={t('crm.authMethod')}>
          <select value={mode} onChange={event=>setMode(event.target.value as Mode)}>
            {connection&&<option value="keep">{t('crm.keepCredentials')}</option>}
            <option value="token">{t('crm.tokenMode')}</option>
            {provider==='zendesk'&&<option value="zendesk-token">{t('crm.zendeskTokenMode')}</option>}
            <option value="oauth">{t('crm.oauthMode')}</option>
          </select>
        </Field>
        {(mode==='token'||mode==='zendesk-token')&&<Input label={t('crm.token')} name="token" type="password" required maxLength={4096} autoComplete="new-password"/>}
        {mode==='zendesk-token'&&<Input label={t('crm.zendeskEmail')} name="zendeskEmail" type="email" required maxLength={254}/>}
        {mode==='oauth'&&<>
          <Input dir="ltr" label={t('crm.clientId')} name="clientId" maxLength={512} required/>
          <Input label={t('crm.clientSecret')} name="clientSecret" type="password" maxLength={4096} autoComplete="new-password" required/>
          {provider==='hubspot'&&<Input label={t('crm.refreshToken')} name="refreshToken" type="password" maxLength={4096} autoComplete="new-password" required/>}
        </>}
      </fieldset>
      <fieldset className="stack crm-fieldset" disabled={task.busy}>
        <legend>{t('crm.statuses')}</legend>
        <p className="muted">{t('crm.statusHint')}</p>
        <div className="crm-columns crm-mapping">
          {categories.map(category=><Input key={category} label={t(`crm.status.${category}`)} name={category}
            defaultValue={connection?.statusMap[category]} maxLength={80}/>)}
        </div>
        <label className="crm-check"><input type="checkbox" name="comments" defaultChecked={connection?.exportComments}/>{t('crm.comments')}</label>
        <label className="crm-check"><input type="checkbox" name="feedback" defaultChecked={connection?.importChanges}/>{t('crm.feedback')}</label>
        <Input label={t('crm.webhookSecret')} name="webhookSecret" type="password" minLength={16} maxLength={256}
          autoComplete="new-password" hint={connection?.webhookConfigured?'crm.webhookSecretKeep'
            :provider==='salesforce'?'crm.salesforceSecretHint':'crm.webhookSecretHint'}/>
        {connection&&<Input label={t('crm.nativeEndpoint')} readOnly
          value={window.location.origin+'/api/crm/hooks/'+connection.id} spellCheck={false}/>}
        {connection&&provider==='salesforce'&&<p className="muted">{t('crm.salesforceWebhookFormat')}</p>}
        {connection&&provider==='servicenow'&&<div className="stack">
          <p className="muted">{t('crm.serviceNowWebhookFormat')}</p>
          <p className="muted">{t('crm.serviceNowWebhookSignature')}</p>
        </div>}
        {connection&&<Input label={t('crm.feedbackEndpoint')} readOnly
          value={window.location.origin+'/api'+path+'/'+connection.id+'/changes'} spellCheck={false}/>}
      </fieldset>
      <ConnectionConflict error={task.error} reload={complete}/>
    </form>
  </Dialog>;
}

function AccountField({projectId,initial,required}:{projectId:string;initial:string;required:boolean}) {
  const {t}=useText();
  const roster=usePages<{id:string;name:string}>(projectPath(projectId)+'/crm/actors');
  const [id,setId]=useState(initial);
  return <div className="stack">
    <Field label={t('crm.account')} hint="crm.accountHint">
      <select name="actorId" required={required} value={id} onChange={event=>setId(event.target.value)}>
        <option value="">{t('crm.choose')}</option>
        {id&&!roster.items.some(account=>account.id===id)&&<option value={id}>{t('crm.selectedAccount')}</option>}
        {roster.items.map(account=><option key={account.id} value={account.id}>{account.name}</option>)}
      </select>
    </Field>
    <Notice error={roster.error}/>
    {roster.hasMore&&<div><button type="button" className="text-btn" onClick={roster.more} disabled={roster.busy}>{t('workspace.more')}</button></div>}
  </div>;
}
