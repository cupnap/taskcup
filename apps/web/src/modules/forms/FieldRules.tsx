import {useState} from 'react';
import type {FormField} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';

const conditionKinds=new Set<FormField['kind']>(['boolean','select','multiselect','radio','checkboxes']);
export const canControlDisplay=(field:FormField)=>conditionKinds.has(field.kind);

export function FieldCondition({field,sources,change}:{field:FormField;sources:FormField[];change:(value:FormField)=>void}) {
  const {t}=useText();
  const condition=field.condition;
  const source=sources.find(item=>item.id===condition?.fieldId);
  const options=source?.kind==='boolean'
    ? [{value:'true',label:t('forms.yes')},{value:'false',label:t('forms.no')}]
    : source?.options??[];
  return <details className="forms-field-rule">
    <summary>{t('forms.condition')}{source&&<span className="muted">{source.label}</span>}</summary>
    <div className="forms-grid">
      <Field label={t('forms.conditionField')}>
        <select value={condition?.fieldId??''} onChange={event=>{
          const fieldId=event.currentTarget.value;
          change({...field,condition:fieldId?{fieldId,values:[],mode:'any'}:undefined});
        }}>
          <option value="">{t('forms.conditionAlways')}</option>
          {condition&&!source&&<option value={condition.fieldId} disabled>{t('forms.invalidMapping')}</option>}
          {sources.map(item=><option key={item.id} value={item.id}>{item.label||t('forms.fieldName')}</option>)}
        </select>
      </Field>
      {condition&&source&&<>
        <Field label={t('forms.conditionMatch')}>
          <select value={condition.mode} onChange={event=>
            change({...field,condition:{...condition,mode:event.currentTarget.value==='all'?'all':'any'}})}>
            <option value="any">{t('forms.conditionAny')}</option>
            <option value="all">{t('forms.conditionAll')}</option>
          </select>
        </Field>
        <fieldset className="forms-choices">
          <legend>{t('forms.conditionValues')}</legend>
          {options.map(option=><label key={option.value} className="forms-check">
            <input type="checkbox" checked={condition.values.includes(option.value)} onChange={event=>{
              const values=event.currentTarget.checked?[...condition.values,option.value]:condition.values.filter(item=>item!==option.value);
              change({...field,condition:{...condition,values}});
            }}/><span>{option.label}</span>
          </label>)}
        </fieldset>
      </>}
    </div>
  </details>;
}

export function FieldValidation({field,change}:{field:FormField;change:(value:FormField)=>void}) {
  const {t}=useText();
  const numeric=field.kind==='number';
  if (!numeric&&!['text','textarea','url','email'].includes(field.kind)) return null;
  const limits=numeric?['min','max'] as const:['minLength','maxLength'] as const;
  return <details className="forms-field-rule">
    <summary>{t('forms.validation')}</summary>
    <div className="forms-grid">
      {limits.map(key=><Input key={key} type="number" label={t(`forms.${key}`)} step={numeric?'any':1}
        min={numeric?undefined:0} max={numeric?undefined:field.kind==='textarea'?20000:255}
        defaultValue={field.validation?.[key]} onChange={event=>{
          const value=event.currentTarget.valueAsNumber;
          change({...field,validation:{...field.validation,[key]:Number.isFinite(value)?value:undefined}});
        }}/>)}
      {!numeric&&<Input label={t('forms.pattern')} hint="forms.patternHint" maxLength={512} spellCheck={false}
        value={field.validation?.pattern??''} onChange={event=>{
          change({...field,validation:{...field.validation,pattern:event.currentTarget.value||undefined}});
        }}/>}
    </div>
  </details>;
}

export function FieldColumns({field,change}:{field:FormField;change:(value:FormField)=>void}) {
  const {t}=useText();
  const [raw,setRaw]=useState(()=>field.columns?.join('\n')??'');
  return <Field label={t('forms.tableColumns')} hint="forms.tableColumnHint">
    <textarea rows={3} value={raw} maxLength={1210} required onChange={event=>{
      const next=event.currentTarget.value;
      setRaw(next);
      change({...field,columns:next.split('\n').map(line=>line.trim()).filter(Boolean)});
    }}/>
  </Field>;
}
