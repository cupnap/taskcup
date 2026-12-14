import {useRef,useState} from 'react';
import {formBuiltinKinds,formChoiceKinds,formCustomFieldKinds,formFieldKindSchema,
  type CustomFieldDefinition,type FormField,type FormTemplateInput} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field,Input} from '../../ui/components';
import {Icon} from '../../ui/icon';
import {newId} from '../../ui/id';
import {canControlDisplay,FieldColumns,FieldCondition,FieldValidation} from './FieldRules';
import {formFieldAvailable,isFormReferenceKind,ReferenceOptions} from './ReferenceOptions';

type Mapping = NonNullable<FormField['mapping']>;
type Choice = FormField['options'][number];
type MappedField = {value:string;mapping:Mapping;label:string;options?:Choice[]};

const builtInTargets = [
  'title','description','dueDate','priorityId','labels','assigneeId','components','fixVersions','affectedVersions','storyPoints','environment','startDate',
  'parentId','sprint','affectedServices',
] as const;
export type FormReferenceChoices = Partial<Record<typeof builtInTargets[number],Choice[]>>;
const mappingValue = (map?:Mapping) => typeof map==='string'?map:map?.customFieldId??'';
const mappingTarget = (value:string) => value==='affectedServices'?'components':value;

export function blankFormField(label='',kind:FormField['kind']='text',mapping?:Mapping,required=false):FormField {
  return {id:newId(),label,kind,mapping,required,help:'',options:[]};
}

function MappingChoices({field,customFields,references,people,projectId,typeId,used,change}:{
  field:FormField;customFields:CustomFieldDefinition[];references:FormReferenceChoices;people:Choice[];used:Set<string>;
  projectId:string;typeId:string;
  change:(value:FormField)=>void;
}) {
  const {t}=useText();
  const current=mappingValue(field.mapping);
  const allowed=(key:string)=>mappingTarget(key)===mappingTarget(current)||!used.has(mappingTarget(key));
  const builtInOptions=builtInTargets.flatMap(value=>{
    if (!allowed(value) || !formBuiltinKinds[value]?.includes(field.kind)) return [];
    return [{value,mapping:value,label:t(`forms.mapping.${value}`),options:references[value]}];
  });
  const customOptions=customFields.flatMap(definition=>{
    if (!allowed(definition.id) || !formCustomFieldKinds[definition.kind]?.includes(field.kind)) return [];
    const live=new Set(definition.options.filter(option=>!option.disabled).map(option=>option.id));
    const options=definition.kind==='version'||definition.kind==='versions'?references.fixVersions
      :definition.options.length?definition.options.filter(option=>live.has(option.id)&&(!option.parentId||live.has(option.parentId)))
        .map(option=>({value:option.id,label:option.name,...(option.parentId&&{parent:option.parentId})})):undefined;
    return [{value:definition.id,mapping:{customFieldId:definition.id},label:definition.name,
      options}];
  });
  const mappings:MappedField[]=[...builtInOptions,...customOptions];
  const selected=mappings.find(item=>item.value===current);
  const peopleField=field.kind==='user'||field.kind==='multiuser';
  const referenceField=isFormReferenceKind(field.kind)?field.kind:undefined;
  const available=selected?.options??(peopleField?people:undefined);
  const choices=available&&[...available,...field.options.filter(option=>!available.some(item=>item.value===option.value))];
  return <>
    <Field label={t('forms.mapping')} hint={field.mapping==='affectedServices'?'forms.affectedServicesHint':undefined}>
      <select value={current} required={field.mapping==='title'} disabled={field.mapping==='title'} onChange={event=>{
        const next=mappings.find(item=>item.value===event.currentTarget.value);
        change({...field,mapping:next?.mapping,options:peopleField||referenceField?field.options:
          next?.options?.slice(0,300)??(available?[]:field.options)});
      }}>
        <option value="">{t('forms.unmapped')}</option>
        {current&&!selected&&<option value={current} disabled>{t('forms.invalidMapping')}</option>}
        {mappings.map(item=><option value={item.value} key={item.value}>{item.label}</option>)}
      </select>
    </Field>
    {choices&&<fieldset className="forms-choices forms-config-choices">
      <legend>{t('forms.useOption')}</legend>
      {!choices.length&&<p className="muted">{t('forms.noChoices')}</p>}
      {choices.map(option=><label key={option.value} className="forms-check" data-secondary={!!option.parent||undefined}>
        <input type="checkbox" checked={field.options.some(item=>item.value===option.value)}
          disabled={field.options.length>=300&&!field.options.some(item=>item.value===option.value) ||
            !!option.parent&&!field.options.some(item=>item.value===option.parent)} onChange={event=>{
          const enabled=new Set(field.options.map(item=>item.value));
          if (event.currentTarget.checked) enabled.add(option.value);
          else {
            enabled.delete(option.value);
            for (const item of choices) if (item.parent===option.value) enabled.delete(item.value);
          }
          change({...field,options:choices.filter(item=>enabled.has(item.value))});
        }}/><span>{option.label}</span>
      </label>)}
    </fieldset>}
    {referenceField&&<ReferenceOptions key={typeId+':'+referenceField} projectId={projectId} typeId={typeId} kind={referenceField}
      selected={field.options} change={options=>change({...field,options})}/>}
    {formChoiceKinds.includes(field.kind)&&!available&&!referenceField&&<StandaloneChoices field={field} change={change}/>}
  </>;
}

function StandaloneChoices({field,change}:{field:FormField;change:(value:FormField)=>void}) {
  const {t}=useText();
  const roots=field.options.filter(option=>!option.parent);
  return <div className="forms-option-list">
    {field.options.map(option=>{
      const amend=(next:Choice)=>change({...field,options:field.options.map(item=>item.value===option.value?next:item)});
      return <div className="forms-option" key={option.value}>
        <Input label={t('forms.option')} value={option.label} required maxLength={120}
          onChange={event=>amend({...option,label:event.currentTarget.value})}/>
        <button type="button" className="icon-btn" aria-label={t('forms.removeOption',{name:option.label})}
          onClick={()=>change({...field,options:field.options.filter(item=>item.value!==option.value&&item.parent!==option.value)})}>
          <Icon name="close"/>
        </button>
        {field.kind==='cascade'&&<Field label={t('forms.optionParent')}>
          <select value={option.parent??''} disabled={field.options.some(item=>item.parent===option.value)}
            onChange={event=>amend({...option,parent:event.currentTarget.value||undefined})}>
            <option value="">{t('forms.optionRoot')}</option>
            {roots.filter(item=>item.value!==option.value).map(item=><option key={item.value} value={item.value}>
              {item.label||t('forms.option')}
            </option>)}
          </select>
        </Field>}
      </div>;
    })}
    <button type="button" className="btn" disabled={field.options.length>=300}
      onClick={()=>change({...field,options:[...field.options,{value:newId(),label:''}]})}><Icon name="plus"/>{t('forms.addOption')}</button>
  </div>;
}

export function FieldBuilder({fields,customFields,references,people,projectId,typeId,access,change}:{
  fields:FormField[];customFields:CustomFieldDefinition[];references:FormReferenceChoices;people:Choice[];
  projectId:string;typeId:string;access:FormTemplateInput['access'];change:(value:FormField[])=>void;
}) {
  const {t,number}=useText();
  const drag=useRef<string>(undefined);
  const editor=useRef<HTMLDivElement>(null);
  const [drop,setDrop]=useState<string>();
  const [announcement,announce]=useState('');
  const used=new Set(fields.map(field=>mappingTarget(mappingValue(field.mapping))));

  function focusField(id:string) {
    window.requestAnimationFrame(()=>{
      const row=editor.current?.querySelector('[data-form-field="'+id+'"]');
      row?.querySelector<HTMLInputElement>('input[data-form-field-name]')?.focus();
    });
  }
  function move(id:string,to:number,restoreFocus=false) {
    const at=fields.findIndex(field=>field.id===id);
    if (at<0||to<0||to>=fields.length||at===to) return;
    const reordered=fields.slice();
    const field=reordered.splice(at,1)[0]!;
    reordered.splice(to,0,field);
    if (reordered.some((item,index)=>item.condition && !reordered.slice(0,index).some(source=>source.id===item.condition?.fieldId))) {
      announce(t('forms.conditionOrder'));
      return;
    }
    change(reordered);
    announce(t('forms.fieldMoved',{name:field.label||t('forms.fieldName'),number:number(to+1)}));
    if (restoreFocus) focusField(id);
  }
  function cancelDrag() {
    drag.current=undefined;
    setDrop(undefined);
  }
  return <div className="forms-builder" ref={editor}>
    <h3>{t('forms.fieldList')}</h3>
    <div className="sr-only" role="status">{announcement}</div>
    <ol className="forms-builder-rows">
      {fields.map((field,index)=>{
        const name=field.label||t('forms.fieldName');
        const fixed=field.mapping==='title';
        const save=(next:FormField)=>change(fields.map(item=>item.id===field.id?next:item));
        const conditionSources=fields.slice(0,index).filter(canControlDisplay);
        function changeKind(kind:FormField['kind']) {
          save({...field,kind,options:[],mapping:undefined,validation:undefined,
            ...(kind==='section'&&{required:false}),
            columns:kind==='table'?[]:undefined,content:kind==='section'?'':undefined});
        }
        return <li key={field.id} className="forms-field-builder" data-form-field={field.id} data-drop-target={drop===field.id||undefined}
          onDragOver={event=>{
            if (!drag.current||drag.current===field.id) return;
            event.preventDefault();
            setDrop(field.id);
          }}
          onDrop={event=>{
            if (!drag.current) return;
            event.preventDefault();
            move(drag.current,index);
            cancelDrag();
          }}>
          <div className="forms-field-head">
            <span className="forms-drag" aria-hidden="true" title={t('forms.fieldDrag',{name})} draggable
              onDragStart={event=>{
                drag.current=field.id;
                event.dataTransfer.setData('text/plain',field.id);
                event.dataTransfer.effectAllowed='move';
              }} onDragEnd={cancelDrag}><Icon name="menu"/></span>
            <div className="forms-field-main">
              <Input label={t('forms.fieldName')} value={field.label} maxLength={120} required data-form-field-name=""
                onChange={event=>save({...field,label:event.currentTarget.value})}/>
            </div>
            <div className="forms-field-actions">
              <button type="button" className="icon-btn forms-move-up" aria-label={t('forms.fieldUp',{name})} disabled={index===0}
                onClick={()=>move(field.id,index-1,true)}><Icon name="down"/></button>
              <button type="button" className="icon-btn" aria-label={t('forms.fieldDown',{name})} disabled={index===fields.length-1}
                onClick={()=>move(field.id,index+1,true)}><Icon name="down"/></button>
              {!fixed&&<button type="button" className="icon-btn" aria-label={t('forms.removeField',{name})}
                onClick={()=>{
                  change(fields.filter(item=>item.id!==field.id));
                  const next=fields[index+1]??fields[index-1];
                  if (next) focusField(next.id);
                }}><Icon name="close"/></button>}
            </div>
          </div>
          <div className="forms-grid">
            <Field label={t('forms.fieldType')}>
              <select disabled={fixed} value={field.kind} onChange={event=>changeKind(formFieldKindSchema.parse(event.currentTarget.value))}>
                {formFieldKindSchema.options.map(kind=><option key={kind} value={kind}
                  disabled={!formFieldAvailable(kind,access)}>{t(`forms.kind.${kind}`)}</option>)}
              </select>
            </Field>
            <Input label={t('forms.fieldHelp')} value={field.help} maxLength={1000}
              onChange={event=>save({...field,help:event.currentTarget.value})}/>
            {field.kind==='section'?<Field label={t('forms.sectionContent')} hint="forms.sectionHint">
              <textarea required rows={4} value={field.content??''} maxLength={20000}
                onChange={event=>save({...field,content:event.currentTarget.value})}/>
            </Field>:<MappingChoices field={field} customFields={customFields} references={references} people={people} used={used}
              projectId={projectId} typeId={typeId}
              change={save}/>}
            {field.kind!=='section'&&<label className="forms-check forms-required-setting">
              <input type="checkbox" checked={field.required} disabled={fixed}
                onChange={event=>save({...field,required:event.currentTarget.checked})}/><span>{t('forms.required')}</span>
            </label>}
            {field.kind==='table'&&<FieldColumns field={field} change={save}/>}
          </div>
          {!fixed&&(conditionSources.length>0||field.condition)&&<FieldCondition field={field} sources={conditionSources} change={save}/>}
          <FieldValidation field={field} change={save}/>
        </li>;
      })}
    </ol>
    <button type="button" className="btn" disabled={fields.length>=100} onClick={()=>{
      const next=blankFormField();
      change([...fields,next]);
      focusField(next.id);
    }}><Icon name="plus"/>{t('forms.addField')}</button>
  </div>;
}
