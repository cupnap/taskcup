import {useState} from 'react';
import {aiEmbeddingProviderSchema,aiFeatureSchema,aiProviderSchema,aiSettingsInputSchema,
  type AiAdminUsage,type AiSettings,type AiSettingsInput,type AiUsageResult} from '@taskcup/shared';
import {get,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field,Input,Loading,Notice,Title} from '../../ui/components';
import {useResource,useTask} from '../../ui/hooks';
import {useAiAvailability,refreshAiFeatures} from './availability';

const path='/admin/ai';
const providers={
  openai:{label:'ai.providerOpenai',endpoint:'https://api.openai.com/v1'},
  anthropic:{label:'ai.providerAnthropic',endpoint:'https://api.anthropic.com/v1'},
  ollama:{label:'ai.providerOllama',endpoint:'http://ollama:11434'},
} as const;

export function AiAdmin() {
  const {t}=useText();
  const {user}=useSession();
  const allowed=user?.actions?.includes('ai.manage');
  const settings=useResource<AiSettings>(allowed?path:null);
  return <>
    <Title title={t('ai.title')}/>
    {!allowed ? <Notice error="FORBIDDEN"/> : settings.error ? <Notice error={settings.error}/> : settings.data ?
      <AiSettingsForm initial={settings.data}/> : <Loading/>}
  </>;
}

function AiSettingsForm({initial}:{initial:AiSettings}) {
  const {t}=useText();
  const [saved,setSaved]=useState(initial);
  const [form,setForm]=useState<AiSettingsInput>(initial);
  const task=useTask();
  const usage=useResource<AiAdminUsage>(path+'/usage');
  const changed=Object.entries(form).some(([key,value])=>(key==='apiKey' || key==='embeddingApiKey')?value!==undefined:
    value!==saved[key as keyof AiSettings]);
  const {provider,enabled,features,embeddingProvider}=form;
  const destinationChanged=form.provider!==saved.provider || (form.endpoint?.trim()??null)!==saved.endpoint;
  const embeddingChanged=embeddingProvider!==saved.embeddingProvider || (form.embeddingEndpoint?.trim()??null)!==saved.embeddingEndpoint;
  function revise(fields:Partial<AiSettingsInput>) {
    task.clear();
    setForm(previous=>({...previous,...fields}));
  }
  function reset(settings:AiSettings) {
    setSaved(settings);
    setForm(settings);
  }
  function save() {
    void task.run(async()=>{
      const input={
        version:form.version,enabled,features,provider,endpoint:form.endpoint,model:form.model,
        monthlyUserCredits:form.monthlyUserCredits,monthlySiteCredits:form.monthlySiteCredits,
        embeddingProvider,embeddingEndpoint:form.embeddingEndpoint,embeddingModel:form.embeddingModel,
        apiKey:form.apiKey,embeddingApiKey:form.embeddingApiKey,
      };
      reset(await send<AiSettings>(path,'PUT',aiSettingsInputSchema,input));
      refreshAiFeatures();
      usage.refresh();
    },'workspace.saved');
  }
  return <div className="ai-page ai-admin">
    <form onSubmit={event=>{event.preventDefault();save();}}>
      <fieldset className="panel ai-panel" disabled={task.busy}>
        <legend>{t('ai.providerSection')}</legend>
        <label className="ai-check ai-main-switch"><input type="checkbox" checked={enabled}
          onChange={event=>revise({enabled:event.currentTarget.checked})}/>{t('ai.enabled')}</label>
        <div className="ai-form-grid">
          <Field label={t('ai.provider')}>
            <select value={provider??''} onChange={event=>{
              const next=aiProviderSchema.safeParse(event.currentTarget.value).data??null;
              revise({provider:next,endpoint:next?providers[next].endpoint:null,model:null,apiKey:undefined});
            }}>
              <option value="">{t('ai.providerNone')}</option>
              {aiProviderSchema.options.map(value=><option key={value} value={value}>{t(providers[value].label)}</option>)}
            </select>
          </Field>
          <Input label={t('ai.endpoint')} hint="ai.endpointHint" type="url" value={form.endpoint??''}
            required={!!provider} disabled={!provider} spellCheck={false} maxLength={2048}
            onChange={event=>revise({endpoint:event.currentTarget.value||null,apiKey:undefined})}/>
          <Input label={t('ai.model')} value={form.model??''} required={!!provider} disabled={!provider}
            spellCheck={false} maxLength={200} onChange={event=>revise({model:event.currentTarget.value||null})}/>
          <Credential configured={saved.keyConfigured} destinationChanged={destinationChanged}
            enabled={!!provider} secret={form.apiKey} revise={apiKey=>revise({apiKey})}/>
        </div>
      </fieldset>
      <fieldset className="panel ai-panel" disabled={task.busy}>
        <legend>{t('ai.embeddingSection')}</legend>
        <div className="ai-form-grid">
          <Field label={t('ai.embeddingProvider')}>
            <select value={embeddingProvider??''} onChange={event=>{
              const next=aiEmbeddingProviderSchema.safeParse(event.currentTarget.value).data??null;
              revise({embeddingProvider:next,embeddingEndpoint:next?providers[next].endpoint:null,embeddingApiKey:undefined});
            }}>
              <option value="">{t('ai.embeddingInherited')}</option>
              {aiEmbeddingProviderSchema.options.map(value=><option key={value} value={value}>{t(providers[value].label)}</option>)}
            </select>
          </Field>
          <Input label={t('ai.embeddingModel')} hint="ai.embeddingHint" value={form.embeddingModel??''}
            spellCheck={false} maxLength={200} required={enabled && (features.includes('similar') || features.includes('semanticSearch'))}
            onChange={event=>revise({embeddingModel:event.currentTarget.value||null})}/>
          {embeddingProvider && <>
            <Input label={t('ai.endpoint')} hint="ai.endpointHint" type="url" value={form.embeddingEndpoint??''}
              required spellCheck={false} maxLength={2048}
              onChange={event=>revise({embeddingEndpoint:event.currentTarget.value||null,embeddingApiKey:undefined})}/>
            <Credential configured={saved.embeddingKeyConfigured} destinationChanged={embeddingChanged}
              enabled secret={form.embeddingApiKey} revise={embeddingApiKey=>revise({embeddingApiKey})}/>
          </>}
        </div>
      </fieldset>
      <fieldset className="panel ai-panel" disabled={task.busy}>
        <legend>{t('ai.features')}</legend>
        <div className="ai-form-grid ai-feature-list">
          {aiFeatureSchema.options.map(feature=><label key={feature} className="ai-check">
            <input type="checkbox" checked={features.includes(feature)} onChange={event=>revise({
              features:event.currentTarget.checked?[...features,feature]:features.filter(value=>value!==feature),
            })}/>
            {t(`ai.feature.${feature}`)}
          </label>)}
        </div>
      </fieldset>
      <fieldset className="panel ai-panel" disabled={task.busy}>
        <legend>{t('ai.limits')}</legend>
        <div className="ai-form-grid">
          <Input label={t('ai.userLimit')} type="number" min={1} max={1000000} required value={form.monthlyUserCredits||''}
            onChange={event=>revise({monthlyUserCredits:Number(event.currentTarget.value)})}/>
          <Input label={t('ai.siteLimit')} type="number" min={1} max={100000000} required value={form.monthlySiteCredits||''}
            onChange={event=>revise({monthlySiteCredits:Number(event.currentTarget.value)})}/>
        </div>
        <p className="muted">{t('ai.usageHint')}</p>
      </fieldset>
      <div className="ai-actions">
        <button type="submit" className="btn primary" disabled={!changed || task.busy}>{t('workspace.save')}</button>
        {task.error==='CONFLICT' && <button type="button" className="btn" disabled={task.busy}
          onClick={()=>void task.run(async()=>reset(await get<AiSettings>(path)))}>{t('ai.configure')}</button>}
        <Notice error={task.error} success={task.success}/>
      </div>
    </form>
    <section className="panel ai-panel">
      <h2>{t('ai.usage')}</h2>
      <p className="muted">{t('ai.usagePeriod')}</p>
      {usage.data ? <div className="ai-form-grid">
        <UsageMeter scope="site" meter={usage.data.site}/>
        <UsageMeter scope="user" meter={usage.data.user}/>
      </div> : usage.error ? <Notice error={usage.error}/> : <Loading/>}
    </section>
  </div>;
}

function Credential({configured,destinationChanged,enabled,secret,revise}:{
  configured:boolean;destinationChanged:boolean;enabled:boolean;
  secret:string|null|undefined;revise:(secret:string|null|undefined)=>void;
}) {
  const {t}=useText();
  const remove=secret===null;
  return <>
    <Input label={t('ai.apiKey')} value={secret??''} type="password" autoComplete="new-password"
      disabled={!enabled || remove} maxLength={4096}
      onChange={event=>revise(event.currentTarget.value||undefined)}/>
    <div className="ai-key-state">
      <strong>{t(configured?'ai.keyConfigured':'ai.keyMissing')}</strong>
      {configured && destinationChanged && <small className="muted">{t('ai.keyDestination')}</small>}
      {configured && !destinationChanged && <label className="ai-check">
        <input type="checkbox" checked={remove} onChange={event=>revise(event.currentTarget.checked?null:undefined)}/>
        {t('ai.keyRemove')}
      </label>}
    </div>
  </>;
}

function UsageMeter({meter,scope}:{meter:AiUsageResult['user'];scope:'user'|'site'}) {
  const {t,number}=useText();
  const label=t(scope==='site'?'ai.siteUsage':'ai.userUsage');
  return <div className="ai-meter">
    <div className="ai-meter-line">
      <strong>{label}</strong><span>{t('ai.usageCount',{used:number(meter.credits),limit:number(meter.limit)})}</span>
    </div>
    <progress aria-label={label} value={Math.min(meter.credits,meter.limit)} max={meter.limit}/>
    <small className="muted">{t('ai.tokens',{input:number(meter.inputTokens),output:number(meter.outputTokens)})}</small>
  </div>;
}

export function AiProfileUsage() {
  const {t}=useText();
  const {enabled}=useAiAvailability();
  const usage=useResource<AiUsageResult>(enabled?'/ai/usage':null);
  if (!enabled) return null;
  return <section className="panel ai-panel ai-profile-usage">
    <h2>{t('ai.usage')}</h2>
    <p className="muted">{t('ai.usagePeriod')}</p>
    {usage.data ? <UsageMeter scope="user" meter={usage.data.user}/> : usage.error ? <Notice error={usage.error}/> : <Loading/>}
  </section>;
}
