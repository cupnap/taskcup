import {pluginText, type PluginProcessCatalogEntry, type PluginProcessRef, type WorkflowPluginRule} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';
import {Icon} from '../../ui/icon';

const moduleId=({pluginKey,moduleKey}:PluginProcessRef)=>pluginKey+'/'+moduleKey;

export function AppModulePicker({value,modules,change}:{value:PluginProcessRef;modules:readonly PluginProcessCatalogEntry[];
  change:(value:PluginProcessRef)=>void}) {
  const {t,locale}=useText();
  const current=moduleId(value);
  const missing=value.pluginKey && !modules.some(item=>moduleId(item)===current &&
    (!value.installationId || value.installationId===item.installationId));
  const selection=value.pluginKey ? missing ? 'unavailable/'+current : current : '';
  return <Field label={t('workflow.pluginModule')}><select required value={selection} onChange={event=>{
    const module=modules.find(item=>moduleId(item)===event.currentTarget.value);
    if (module) change({pluginKey:module.pluginKey,moduleKey:module.moduleKey,installationId:module.installationId,config:value.config});
  }}>
    <option value="">{t('workflow.choosePlugin')}</option>
    {missing && <option value={selection}>{t('workflow.missingPluginModule',{key:current})}</option>}
    {modules.map(item=><option key={moduleId(item)} value={moduleId(item)}>
      {t('workflow.pluginModuleOption',{title:pluginText(item.title, locale),key:item.pluginKey})}
    </option>)}
  </select></Field>;
}

export function AppModuleConfig({config={},change}:{config?:Record<string,string>;change:(value:Record<string,string>)=>void}) {
  const {t}=useText();
  const rows=Object.entries(config);
  return <details className="wf-plugin-config">
    <summary>{t('workflow.pluginConfig')}</summary>
    {rows.map(([key,value],index)=><div className="wf-plugin-row" key={index}>
      <Input label={t('workflow.pluginConfigName')} required pattern="[A-Za-z][A-Za-z0-9_\-]*" maxLength={64} value={key}
        onChange={event=>{
          const next=event.currentTarget.value;
          if (Object.hasOwn(config,next)) return;
          change(Object.fromEntries(rows.map(([name,entry],i)=>[i===index?next:name,entry])));
        }}/>
      <Input label={t('workflow.pluginConfigValue')} value={value} maxLength={512}
        onChange={event=>change({...config,[key]:event.currentTarget.value})}/>
      <button aria-label={t('workflow.removePluginConfig',{name:key})} className="icon-btn" type="button"
        onClick={()=>change(Object.fromEntries(rows.filter((_row,i)=>i!==index)))}><Icon name="close"/></button>
    </div>)}
    <button className="text-btn" type="button" disabled={rows.length>=16 || Object.hasOwn(config,'')}
      onClick={()=>change({...config,'':''})}>{t('workflow.addPluginConfig')}</button>
  </details>;
}

export function WorkflowAppRules({value=[],modules,change,offerPolicy=true}:{
  value?:WorkflowPluginRule[];modules:PluginProcessCatalogEntry[];
  change:(value:WorkflowPluginRule[])=>void;offerPolicy?:boolean;
}) {
  const {t}=useText();
  if (!value.length && !modules.length) return null;
  const unused=modules.filter(item=>!value.some(rule=>moduleId(rule)===moduleId(item)));
  return <div className="wf-plugin-rules">
    {value.map((rule,index)=>{
      const update=(next:WorkflowPluginRule)=>change(value.map((item,i)=>i===index?next:item));
      const local=modules.find(item=>moduleId(item)===moduleId(rule));
      return <div key={index}>
        <div className="wf-plugin-row">
          <AppModulePicker value={rule} modules={local?[local,...unused]:unused}
            change={next=>update({...next,onUnavailable:rule.onUnavailable})}/>
          <button className="icon-btn" type="button" aria-label={t('workflow.removePluginRule',{key:moduleId(rule)})}
            onClick={()=>change(value.filter((_,i)=>i!==index))}><Icon name="close"/></button>
        </div>
        {offerPolicy && <Field label={t('workflow.pluginUnavailablePolicy')}>
          <select value={rule.onUnavailable??'deny'} onChange={event=>update({
            ...rule,onUnavailable:event.currentTarget.value==='skip'?'skip':'deny',
          })}>
            <option value="deny">{t('workflow.pluginUnavailableDeny')}</option>
            <option value="skip">{t('workflow.pluginUnavailableSkip')}</option>
          </select>
        </Field>}
        <AppModuleConfig config={rule.config} change={config=>update({...rule,config})}/>
      </div>;
    })}
    {!!unused.length && value.length<4 && <button className="text-btn" type="button" onClick={()=>{
      const first=unused[0]!;
      change([...value,{pluginKey:first.pluginKey,moduleKey:first.moduleKey,installationId:first.installationId}]);
    }}>{t('workflow.addPluginRule')}</button>}
  </div>;
}
