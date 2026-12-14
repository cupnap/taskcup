import {useState} from 'react';
import {collectorEnvironmentKeys,type FormTemplateInput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';

type Collector=NonNullable<FormTemplateInput['collector']>;

export function CollectorSettings({value,onChange}:{
  value:FormTemplateInput['collector'];onChange:(value:FormTemplateInput['collector'])=>void;
}) {
  const {t}=useText();
  const [origins,setOrigins]=useState(value?.origins.join('\n')??'');
  function setEnabled(enabled:boolean) {
    if (!enabled) return onChange(null);
    onChange({buttonText:t('forms.collectorDefault'),origins:splitOrigins(origins),trigger:'floating',environment:[]});
  }
  function change<K extends keyof Collector>(key:K,next:Collector[K]) {
    if (value) onChange({...value,[key]:next});
  }
  return <div className="forms-stack">
    <label className="forms-check">
      <input type="checkbox" checked={!!value} onChange={event=>setEnabled(event.currentTarget.checked)}/>
      <span>{t('forms.collector')}</span>
    </label>
    {value&&<>
      <div className="forms-grid">
        <Field label={t('forms.collectorOrigins')} hint="forms.collectorOriginsHint">
          <textarea rows={2} value={origins} required maxLength={5140} onChange={event=>{
            setOrigins(event.currentTarget.value);
            change('origins',splitOrigins(event.currentTarget.value));
          }}/>
        </Field>
        <Field label={t('forms.collectorTrigger')}>
          <select value={value.trigger??'floating'} onChange={event=>
            change('trigger',event.currentTarget.value==='custom'?'custom':'floating')}>
            <option value="floating">{t('forms.collectorFloating')}</option>
            <option value="custom">{t('forms.collectorCustom')}</option>
          </select>
        </Field>
      </div>
      <Input label={t('forms.collectorButton')} required maxLength={120} value={value.buttonText}
        onChange={event=>change('buttonText',event.currentTarget.value)}/>
      <fieldset className="forms-stack forms-fieldset forms-tight">
        <legend>{t('forms.collectorContext')}</legend>
        <p className="muted">{t('forms.collectorContextHint')}</p>
        {collectorEnvironmentKeys.map(type=><label className="forms-check" key={type}>
          <input type="checkbox" checked={value.environment?.includes(type)??false} onChange={event=>{
            const selected=new Set(value.environment);
            if (event.currentTarget.checked) selected.add(type);
            else selected.delete(type);
            change('environment',collectorEnvironmentKeys.filter(key=>selected.has(key)));
          }}/><span>{t(`forms.collectorContext.${type}`)}</span>
        </label>)}
      </fieldset>
    </>}
  </div>;
}

function splitOrigins(input:string) {
  return [...new Set(input.split(/\r?\n/).map(line=>line.trim()).filter(Boolean))];
}
