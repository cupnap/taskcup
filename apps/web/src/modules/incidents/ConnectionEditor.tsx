import {useEffect,useId,useRef,useState} from 'react';
import {incidentConnectionEditSchema,incidentConnectionInputSchema,incidentProviderSchema,sentryRuleSchema,type IncidentConnection} from '@taskcup/shared';
import {send} from '../../client';
import {useText,type MessageKey} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Dialog} from '../chat/common';
import {issueFormText,useIssueMembers,useIssueOptions} from '../issues/api';

export function ConnectionError({error,reload,conflict='incidents.stale'}:{
  error?:string;reload:()=>void;conflict?:MessageKey;
}) {
  const {t}=useText();
  const refresh=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if (error==='CONFLICT') refresh.current?.focus();
  },[error]);
  if (error!=='CONFLICT') return <Notice error={error}/>;
  return <div className="incident-conflict">
    <p className="notice error" role="alert">{t(conflict)}</p>
    <div><button className="btn" type="button" onClick={()=>reload()} ref={refresh}>{t('incidents.refresh')}</button></div>
  </div>;
}

export function ConnectionEditor({path,projectId,current,close,reload,saved}:{
  path:string;projectId:string;current?:IncidentConnection;close:()=>void;reload:()=>void;saved:()=>void;
}) {
  const {t}=useText();
  const task=useTask();
  const formId=useId();
  const options=useIssueOptions(projectId);
  const [provider,setProvider]=useState(current?.provider??'sentry');
  const [sentrySync,setSentrySync]=useState(!!current?.sentrySync);
  const [sentryRule,setSentryRule]=useState(!!current?.sentryRule);
  const [selectedType,setSelectedType]=useState(current?.typeId??'');
  const relay=provider==='datadog'||provider==='new-relic';
  const types=options.data?.types.filter(type=>!type.subtask)??[];
  const statuses=options.data?.statuses??[];
  const footer=<div className="button-row incident-dialog-actions">
    <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
    <button className="btn primary" form={formId} type="submit"
      disabled={task.busy||!options.data||task.error==='CONFLICT'}>{t('workspace.save')}</button>
  </div>;
  return <Dialog title={t(current?'incidents.edit':'incidents.add')} close={close} busy={task.busy} footer={footer}>
    <form id={formId} className="stack incident-editor" onSubmit={event=>{
      event.preventDefault();
      if (task.busy||!options.data||task.error==='CONFLICT') return;
      const form=new FormData(event.currentTarget);
      const signingSecret=issueFormText(form,'signingSecret');
      const actorId=issueFormText(form,'actorId').trim();
      const typeId=issueFormText(form,'typeId');
      const fields={
        name:issueFormText(form,'name'),
        resolvedStatusId:issueFormText(form,'resolvedStatusId')||null,
        reopenedStatusId:issueFormText(form,'reopenedStatusId')||null,
      };
      const addSentry=provider==='sentry'&&sentrySync;
      const baseUrl=issueFormText(form,'sentryBaseUrl');
      const organization=issueFormText(form,'sentryOrganization');
      const apiToken=issueFormText(form,'sentryApiToken');
      const rule=provider==='sentry'&&sentryRule?{
        projects:issueFormText(form,'sentryProjects').split(',').map(value=>value.trim()).filter(Boolean),
        levels:form.getAll('sentryLevel'),
        minOccurrences:Number(form.get('sentryOccurrences')),
      }:null;
      void task.run(async()=>{
        const activeRule=rule&&sentryRuleSchema.parse(rule);
        if (current) {
          const changed=addSentry && (!current.sentrySync || baseUrl!==current.sentrySync.baseUrl ||
            organization!==current.sentrySync.organization || apiToken);
          await send(path+'/'+current.id,'PATCH',incidentConnectionEditSchema,{
            name:fields.name,version:current.version,enabled:form.has('enabled'),
            ...(fields.resolvedStatusId!==current.resolvedStatusId&&{resolvedStatusId:fields.resolvedStatusId}),
            ...(fields.reopenedStatusId!==current.reopenedStatusId&&{reopenedStatusId:fields.reopenedStatusId}),
            ...(actorId&&actorId!==current.actorId&&{actorId}),
            ...(typeId&&typeId!==current.typeId&&{typeId}),
            ...(signingSecret&&{signingSecret}),
            ...(changed&&{sentrySync:{baseUrl,organization,apiToken:apiToken||undefined}}),
            ...(!addSentry&&current.sentrySync&&{sentrySync:null}),
            ...(provider==='sentry'&&JSON.stringify(activeRule)!==JSON.stringify(current.sentryRule)&&{sentryRule:activeRule}),
          });
        } else {
          const secret=signingSecret || Array.from(crypto.getRandomValues(new Uint8Array(32)),value=>value.toString(16).padStart(2,'0')).join('');
          await send(path,'POST',incidentConnectionInputSchema,{
            ...fields,provider,actorId,typeId,signingSecret:secret,...(addSentry&&{sentrySync:{baseUrl,organization,apiToken}}),
            ...(activeRule&&{sentryRule:activeRule}),
          });
        }
        saved();
      });
    }}>
      <fieldset className="incident-fields" disabled={task.busy}>
        <div className="field-row">
          <Input label={t('incidents.name')} name="name" defaultValue={current?.name} maxLength={120} required data-initial-focus/>
          <Field label={t('incidents.provider')}>
            <select name="provider" value={provider} disabled={!!current}
              onChange={event=>setProvider(incidentProviderSchema.parse(event.currentTarget.value))}>
              {incidentProviderSchema.options.map(value=><option key={value} value={value}>{t(`incidents.provider.${value}`)}</option>)}
            </select>
          </Field>
        </div>
        {current&&<label className="incident-choice">
          <input type="checkbox" name="enabled" defaultChecked={current.enabled}/>{t('incidents.receive')}
        </label>}
        <ServiceAccountField projectId={projectId} initial={current?.actorId??''} required={!current||!!current.actorId}/>
        <Field label={t('incidents.issueType')}>
          <select name="typeId" required={!current||!!current.typeId} value={selectedType} disabled={!options.data}
            onChange={event=>setSelectedType(event.target.value)}>
            <option value="">{t('incidents.chooseType')}</option>
            {current?.typeId&&!types.some(type=>type.id===current.typeId)&&
              <option value={current.typeId}>{t('incidents.missingType')}</option>}
            {types.map(type=><option key={type.id} value={type.id}>{type.name}</option>)}
          </select>
        </Field>
        <Input label={t(current?'incidents.newSigningSecret':'incidents.signingSecret')} name="signingSecret" type="password"
          hint={current?'incidents.signingEditHint':relay?'incidents.relaySecretHint':'incidents.signingHint'}
          minLength={16} maxLength={512} required={!current&&relay} autoComplete="new-password" spellCheck={false}/>
      </fieldset>
      <fieldset className="incident-workflow" disabled={task.busy||!options.data}>
        <legend>{t('incidents.transitionSection')}</legend>
        <div className="field-row">
          <StatusSelect name="resolvedStatusId" label={t('incidents.resolve')} value={current?.resolvedStatusId} items={statuses}
            required={provider==='sentry'&&sentrySync}/>
          <StatusSelect name="reopenedStatusId" label={t('incidents.reopen')} value={current?.reopenedStatusId} items={statuses}
            required={provider==='sentry'&&sentrySync}/>
        </div>
        <p className="muted">{t('incidents.transitionHint')}</p>
      </fieldset>
      {provider==='sentry'&&<fieldset className="incident-workflow" disabled={task.busy}>
        <legend>{t('incidents.sentry.rule')}</legend>
        <label className="incident-choice">
          <input type="checkbox" checked={sentryRule} onChange={event=>setSentryRule(event.target.checked)}/>
          {t('incidents.sentry.autoCreate')}
        </label>
        {sentryRule&&<>
          <Input name="sentryProjects" label={t('incidents.sentry.projects')} hint="incidents.sentry.projectsHint"
            defaultValue={current?.sentryRule?.projects.join(', ')} maxLength={1024}/>
          <Field label={t('incidents.sentry.levels')} hint="incidents.sentry.levelsHint">
            <select name="sentryLevel" multiple defaultValue={current?.sentryRule?.levels??[]}>
              {sentryRuleSchema.shape.levels.element.options.map(level=>
                <option key={level} value={level}>{t(`incidents.sentry.level.${level}`)}</option>)}
            </select>
          </Field>
          <Input name="sentryOccurrences" label={t('incidents.sentry.occurrences')} type="number" min={1} max={1_000_000_000}
            defaultValue={current?.sentryRule?.minOccurrences??1} required/>
        </>}
      </fieldset>}
      {provider==='sentry'&&<fieldset className="incident-workflow" disabled={task.busy}>
        <legend>{t('incidents.sentry.section')}</legend>
        <label className="incident-choice">
          <input type="checkbox" checked={sentrySync} onChange={event=>setSentrySync(event.target.checked)}/>
          {t('incidents.sentry.enabled')}
        </label>
        {sentrySync&&<>
          {current?.sentrySync?.reconnectRequired&&<p className="notice error" role="status">{t('incidents.sentryReconnectNotice')}</p>}
          <Input name="sentryBaseUrl" type="url" label={t('incidents.sentry.url')}
            defaultValue={current?.sentrySync?.baseUrl??'https://sentry.io'} maxLength={2048} required/>
          <Input name="sentryOrganization" label={t('incidents.sentry.organization')}
            defaultValue={current?.sentrySync?.organization} maxLength={128} required/>
          <Input name="sentryApiToken" type="password" label={t('incidents.sentry.token')} hint="incidents.sentry.tokenHint"
            autoComplete="new-password" minLength={16} maxLength={512} required={!current?.sentrySync}/>
        </>}
      </fieldset>}
      {!options.data&&!options.error&&<Loading/>}
      {options.error&&<div className="incident-conflict">
        <Notice error={options.error}/>
        <button className="btn" type="button" onClick={options.refresh}>{t('workspace.retry')}</button>
      </div>}
      <ConnectionError error={task.error} reload={reload}/>
    </form>
  </Dialog>;
}

function StatusSelect({name,label,value,items,required}:{
  name:string;label:string;value?:string|null;items:readonly {id:string;name:string}[];required?:boolean;
}) {
  const {t}=useText();
  const [selected,setSelected]=useState(value??'');
  return <Field label={label}>
    <select name={name} value={selected} required={required} onChange={event=>setSelected(event.target.value)}>
      <option value="">{t('incidents.keepStatus')}</option>
      {value&&!items.some(item=>item.id===value)&&<option value={value}>{t('incidents.missingStatus')}</option>}
      {items.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
    </select>
  </Field>;
}

function ServiceAccountField({projectId,initial,required}:{projectId:string;initial:string;required:boolean}) {
  const {t}=useText();
  const roster=useIssueMembers(projectId);
  const accounts=roster.items.filter(item=>item.serviceAccount&&item.active);
  const [actorId,setActorId]=useState(initial);
  return <div className="incident-account">
    <Field label={t('incidents.serviceAccount')} hint="incidents.serviceAccountHint">
        <select name="actorId" value={actorId} required={required} onChange={event=>setActorId(event.target.value)}>
          <option value="">{t('incidents.chooseAccount')}</option>
          {actorId&&!accounts.some(item=>item.userId===actorId)&&<option value={actorId}>{t('incidents.selectedAccount')}</option>}
          {accounts.map(item=><option key={item.userId} value={item.userId}>{item.name}</option>)}
        </select>
    </Field>
    {!roster.loaded&&!roster.error&&<Loading/>}
    {!accounts.length&&(roster.loaded||roster.error)&&<p className="muted">{t('incidents.noAccounts')}</p>}
    {roster.hasMore&&<div><button type="button" className="text-btn" onClick={roster.more}
      disabled={roster.busy}>{t('incidents.moreAccounts')}</button></div>}
  </div>;
}
