import {useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {zoomAuthorizationMode,zoomSettingsInputSchema,type Project,type ZoomSettings} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {issueFormText} from '../issues/api';
import {ConnectionError} from './ConnectionEditor';

export function ZoomSettingsPanel() {
  const {base,project}=useOutletContext<{base:string;project:Project}>();
  const {t}=useText();
  const path=base+'/incidents/zoom';
  const config=useResource<{settings:ZoomSettings|null}>(path);
  const loaded=config.data!==undefined;
  return <section className="incident-settings">
    <div className="page-heading"><h2>{t('incidents.zoom.settingsTitle')}</h2></div>
    <p className="muted">{t('incidents.zoom.settingsHelp')}</p>
    {loaded&&<ZoomSettingsForm key={config.data?.settings?.version??0} path={path} config={config.data?.settings??null} refresh={config.refresh}
      writable={!project.archived&&project.actions.includes('incidents.manage')}/>}
    {!loaded&&!config.error&&<Loading/>}
    {config.error&&<div className="stack">
      <Notice error={config.error}/><button className="btn" type="button" onClick={config.refresh}>{t('workspace.retry')}</button>
    </div>}
  </section>;
}

function ZoomSettingsForm({path,config,refresh,writable}:{
  path:string;config:ZoomSettings|null;refresh:()=>void;writable:boolean;
}) {
  const {t}=useText();
  const task=useTask();
  const [mode,setMode]=useState(config?.authorizationMode??'account');
  return <form className="panel stack incident-zoom-settings" onSubmit={event=>{
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const clientSecret=issueFormText(form,'clientSecret');
    void task.run(async()=>{
      await send(path,'PUT',zoomSettingsInputSchema,{
        version:config?.version??0,enabled:form.has('enabled'),accountId:issueFormText(form,'accountId')||null,
        clientId:issueFormText(form,'clientId'),host:issueFormText(form,'host')||null,clientSecret:clientSecret||undefined,
        authorizationMode:mode,
      });
      refresh();
    },'workspace.saved');
  }}>
    <fieldset className="incident-fields" disabled={!writable||task.busy}>
      <Field label={t('incidents.zoom.authorizationMode')}>
        <select value={mode} onChange={event=>setMode(zoomAuthorizationMode.parse(event.currentTarget.value))}>
          <option value="account">{t('incidents.zoom.accountAuthorization')}</option>
          <option value="user">{t('incidents.zoom.userAuthorization')}</option>
        </select>
      </Field>
      <div className="field-row">
        {mode==='account'&&<Input name="accountId" label={t('incidents.zoom.accountId')}
          defaultValue={config?.accountId??undefined} maxLength={200} required/>}
        <Input dir="ltr" name="clientId" label={t('incidents.zoom.clientId')} defaultValue={config?.clientId} maxLength={200} required/>
      </div>
      <Input name="clientSecret" label={t('incidents.zoom.clientSecret')} type="password" minLength={16} maxLength={512}
        autoComplete="new-password" hint={config?.credentialConfigured?'incidents.zoom.savedSecret':undefined}
        required={!config?.credentialConfigured}/>
      {mode==='account'?<Input dir="ltr" name="host" label={t('incidents.zoom.host')} defaultValue={config?.host??undefined} maxLength={200} required/>
        :<Input label={t('incidents.zoom.redirect')} value={window.location.origin+'/api/incidents/zoom/oauth/callback'} readOnly/>}
      <label className="incident-choice">
        <input type="checkbox" name="enabled" defaultChecked={config?.enabled??true}/>{t('incidents.zoom.enabled')}
      </label>
    </fieldset>
    <ConnectionError error={task.error} reload={refresh} conflict="incidents.zoom.settingsStale"/>
    <Notice success={task.success}/>
    {writable&&<div className="button-row">
      <button className="btn primary" type="submit" disabled={task.busy||task.error==='CONFLICT'}>{t('workspace.save')}</button>
    </div>}
  </form>;
}
