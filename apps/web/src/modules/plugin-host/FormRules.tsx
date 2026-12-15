import {Fragment,useState,type FormEvent,type ReactElement} from 'react';
import {pluginText, documentToText,richDocumentSchema,type PluginUiModification} from '@taskcup/shared';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {useResource} from '../../ui/hooks';
import {readFields} from '../customfields/values';
import {useDemoMode} from '../demo/Demo';

type Value=NonNullable<PluginUiModification['when']>['value'];
type FormContext={view:'create'|'edit'|'transition';projectId:string;issueTypeId:string;issueId?:string};
type Applied={context:string;active:Map<string,PluginUiModification>;seeds:Map<string,{value:Value;revision:number}>};
type LocalOptions=NonNullable<PluginUiModification['options']>;
const text=(value:unknown)=>typeof value==='string' || typeof value==='number' || typeof value==='boolean'?String(value):'';

function scalar(value:unknown):unknown {
  const document=typeof value==='object' && value!==null && richDocumentSchema.safeParse(value);
  return document && document.success?documentToText(document.data):value;
}

function matches(condition:NonNullable<PluginUiModification['when']>,value:unknown) {
  const current=scalar(value);
  if (current==null || current==='') return condition.value===null || condition.value==='';
  if (typeof condition.value==='number') return current===condition.value ||
    typeof current==='string' && current.trim()!=='' && Number(current)===condition.value;
  return current===condition.value;
}

function appliedRules(previous:Applied,context:string,active:Map<string,PluginUiModification>) {
  if (previous.context===context && previous.active.size===active.size &&
    [...active].every(([field,rule])=>previous.active.get(field)===rule)) return previous;
  const seeds=new Map(previous.context===context?previous.seeds:[]);
  for (const [field,rule] of active) {
    if (previous.context===context && previous.active.get(field)===rule) continue;
    seeds.set(field,{value:rule.setValue!,revision:(seeds.get(field)?.revision??0)+1});
  }
  return {context,active,seeds};
}

function formData(form:HTMLFormElement) {
  const readonly=form.querySelectorAll<HTMLFieldSetElement>('fieldset[data-plugin-readonly]');
  try {
    // Keep read-only values in the form payload while excluding hidden fields.
    for (const field of readonly) field.disabled=false;
    return new FormData(form);
  } finally {
    for (const field of readonly) field.disabled=true;
  }
}

export function usePluginFormRules(context:FormContext,initial:Readonly<Record<string,unknown>>,enabled=true) {
  const {locale}=useText();
  const {user}=useSession();
  const allowed=!useDemoMode() && user?.actions?.includes('plugins.view');
  const query=new URLSearchParams(context).toString();
  const {data}=useResource<PluginUiModification[]>(enabled && allowed && context.issueTypeId ? '/plugins/ui-modifications?'+query : null);
  const [observed,observe]=useState<{context:string;values:Record<string,unknown>}>();
  const [previous,setApplied]=useState<Applied>(()=>({context:query,active:new Map(),seeds:new Map()}));
  const fields=new Map<string,PluginUiModification>();
  const valueRules=new Map<string,PluginUiModification>();
  for (const rule of data??[]) {
    if (rule.when) {
      const {field}=rule.when;
      const value=observed?.context===query && Object.hasOwn(observed.values,field)?observed.values[field]:initial[field];
      if (!matches(rule.when,value)) continue;
    }
    if (rule.setValue!==undefined && !valueRules.has(rule.field)) valueRules.set(rule.field,rule);
    const old=fields.get(rule.field);
    fields.set(rule.field,{
      ...rule,
      label:old?.label??rule.label,description:old?.description??rule.description,hidden:old?.hidden??rule.hidden,
      required:old?.required??rule.required,readOnly:old?.readOnly??rule.readOnly,options:old?.options??rule.options,
    });
  }
  const applied=appliedRules(previous,query,valueRules);
  if (applied!==previous) setApplied(applied);
  const label=(field:string,fallback:string)=>pluginText(fields.get(field)?.label, locale)??fallback;
  const required=(field:string,baseline=false)=>baseline || fields.get(field)?.required===true;
  const visible=(field:string,baseline=false)=>required(field,baseline) || !fields.get(field)?.hidden;
  const writable=(field:string,baseline=false)=>visible(field,baseline) && !fields.get(field)?.readOnly;
  const description=(field:string)=>pluginText(fields.get(field)?.description, locale);
  const options=(field:string):LocalOptions|undefined=>fields.get(field)?.options;
  const observedValue=(field:string,fallback:unknown)=>observed?.context===query && Object.hasOwn(observed.values,field)
    ? observed.values[field] : fallback;
  return {
    label,
    overrideLabel:(field:string)=>pluginText(fields.get(field)?.label, locale),
    required,
    visible,
    writable,
    description,
    options,
    value:(field:string,fallback:unknown)=>applied.seeds.get(field)?.value??(applied.seeds.has(field)?null:fallback),
    current:observedValue,
    formData,
    revision:(field:string)=>applied.seeds.get(field)?.revision??0,
    text:(field:string,fallback:unknown)=>text(applied.seeds.has(field)?applied.seeds.get(field)?.value:fallback),
    optionLabel:(field:string,value:string,fallback:string)=>pluginText(options(field)?.find(option=>String(option.value)===value)?.label, locale)??fallback,
    admitsOption:(field:string,value:string,current?:string|null)=>!options(field) ||
      value===current || !!options(field)?.some(option=>String(option.value)===value),
    track:(event:FormEvent<HTMLFormElement>)=>{
      if (!data?.some(rule=>rule.when)) return;
      const form=formData(event.currentTarget);
      const custom=readFields(form);
      const values=observed?.context===query?{...observed.values}:{};
      const inputs=new Set(data.flatMap(rule=>rule.when?[rule.field,rule.when.field]:[rule.field]));
      for (const field of inputs) {
        if (Object.hasOwn(custom,field)) values[field]=custom[field];
        else if (form.has(field)) {
          const value=form.get(field);
          values[field]=field==='assigneeId' && value==='unassigned'?'':value;
        }
      }
      observe({context:query,values});
    },
    decorate:(field:string,control:ReactElement|false|null|undefined,baseline=false):ReactElement|null=>{
      if (!control) return null;
      const hint=description(field);
      const hidden=!visible(field,baseline);
      const disabled=!writable(field,baseline);
      return <fieldset className="plugin-form-field" hidden={hidden} disabled={disabled}
        data-plugin-readonly={!hidden && disabled ? '' : undefined}>
        <Fragment key={applied.seeds.get(field)?.revision??0}>{control}</Fragment>
        {hint && <small className="muted plugin-field-hint">{hint}</small>}
      </fieldset>;
    },
  };
}
export type PluginFormRules=ReturnType<typeof usePluginFormRules>;
