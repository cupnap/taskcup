import {useState} from 'react';
import {formAnswersSchema,formStatusSchema,issueKeySchema,type FormAnswers,type FormTemplate,type IssueForm} from '@taskcup/shared';
import {Field,Input,Loading,Notice} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {More} from '../issues/common';
import {AnswerFields} from '../forms/AnswerFields';
import {formsPath,issueFormsPath} from '../forms/paths';
import {Choice,IdField,Toggle,useWords} from './controls';

type ActionName='forms.attach'|'forms.copy'|'forms.status';
type Config=Record<string,string>;

function useTemplates(projectId:string|undefined,available=false) {
  return usePages<FormTemplate>(projectId?formsPath(projectId)+(available?'?available=true':''):null);
}

function TemplateListState({list}:{list:ReturnType<typeof useTemplates>}) {
  return !list.loaded && !list.error ? <Loading/> : <>
    <Notice error={list.error}/>
    {list.hasMore&&<More more={list.more} busy={list.busy}/>}
  </>;
}

export function FormTriggerTemplates({projectId,templateIds,change}:{
  projectId:string;templateIds:string[];change:(ids:string[])=>void;
}) {
  const w=useWords();
  const list=useTemplates(projectId);
  const unseen=templateIds.filter(id=>!list.items.some(item=>item.id===id));
  const options=[...list.items,...unseen.map(id=>({id,name:w('formUnavailable')}))];
  return <fieldset className="automation-form-group">
    <legend>{w('formTemplates')}</legend>
    <small>{w('formTriggerHint')}</small>
    <div className="automation-checks">{options.map(form=><Toggle key={form.id} label={form.name}
      checked={templateIds.includes(form.id)} disabled={!templateIds.includes(form.id)&&templateIds.length>=100}
      change={on=>change(on?[...templateIds,form.id]:templateIds.filter(id=>id!==form.id))}/>)}</div>
    <TemplateListState list={list}/>
  </fieldset>;
}

function CopyFormFields({config,change}:{config:Config;change:(config:Config)=>void}) {
  const w=useWords();
  const [source,setSource]=useState(config.sourceIssueKey??'');
  const key=issueKeySchema.safeParse(source);
  const list=usePages<IssueForm>(key.success?issueFormsPath(key.data):null);
  const formId=config.sourceFormId??'';
  const ids=config.sourceFormIds?.split(',')??(formId?[formId]:[]);
  const unavailable=ids.filter(id=>!list.items.some(item=>item.id===id));
  const options=[...list.items,...unavailable.map(id=>({id,name:w('formResponseUnavailable')}))];
  function updateSelection(selected:string[]) {
    change({sourceIssueKey:config.sourceIssueKey??'',...(selected.length?{sourceFormIds:selected.join(',')}:{})});
  }
  return <>
    <Input dir="ltr" label={w('formSourceIssue')} hint="automation.formSourceHint" required value={config.sourceIssueKey??''}
      onBlur={event=>setSource(event.currentTarget.value)}
      onChange={event=>change({sourceIssueKey:event.currentTarget.value})}/>
    {key.success ? <>
      <fieldset className="automation-form-group">
        <legend>{w('formSourceResponses')}</legend>
        <small>{w('formCopyHint')}</small>
        <div className="automation-checks">{options.map(option=><Toggle key={option.id} label={option.name}
          checked={ids.includes(option.id)} disabled={!ids.includes(option.id)&&ids.length>=100}
          change={on=>updateSelection(on?[...ids,option.id]:ids.filter(id=>id!==option.id))}/>)}</div>
        <Notice error={list.error}/>
        {list.hasMore&&<More more={list.more} busy={list.busy}/>}
      </fieldset>
    </> : <Input dir="ltr" label={w('formSourceResponse')} hint="automation.formCopyHint" value={formId} onChange={event=>{
      const id=event.currentTarget.value;
      change(id?{...config,sourceFormId:id}:{sourceIssueKey:config.sourceIssueKey??''});
    }}/>}
  </>;
}

function StatusFormFields({projectId,config,change}:{projectId:string;config:Config;change:(config:Config)=>void}) {
  const w=useWords();
  const list=useTemplates(projectId);
  const [specific,setSpecific]=useState(config.formId!==undefined);
  const status=formStatusSchema.safeParse(config.status).data??'submitted';
  const statusChoices=formStatusSchema.options;
  function updateMode(next:boolean) {
    setSpecific(next);
    change(next?{status,formId:'{{form.id}}'}:{status,templateId:''});
  }
  return <>
    <Toggle label={w('formUseResponse')} checked={specific} change={updateMode}/>
    {specific ? <Input dir="ltr" label={w('formResponseId')} hint="automation.formResponseHint" required value={config.formId??''}
      onChange={event=>change({status,formId:event.currentTarget.value})}/> : <>
      <IdField message="formTemplate" options={list.items} value={config.templateId??''}
        change={templateId=>change({status,templateId})}/>
      <TemplateListState list={list}/>
    </>}
    <Choice message="formTargetStatus" values={statusChoices} value={status}
      text={state=>w(state==='open'?'formOpen':state==='locked'?'formLocked':'formSubmitted')}
      change={next=>change({...config,status:next})}/>
  </>;
}

function parsePrefill(text?:string):FormAnswers|undefined {
  if (!text?.trim()) return {};
  try { return formAnswersSchema.safeParse(JSON.parse(text)).data; }
  catch { return undefined; }
}

function staticPrefill(answers:FormAnswers) {
  // Preserve typed braces through template evaluation.
  return JSON.stringify(answers).replaceAll('{{','\\u007b\\u007b');
}

function AttachFormFields({projectId,config,change}:{projectId:string;config:Config;change:(config:Config)=>void}) {
  const w=useWords();
  const list=useTemplates(projectId,true);
  const selected=list.items.find(item=>item.id===config.templateId);
  const [expression,setExpression]=useState(config.answers?.includes('{{')??false);
  const [multiple,setMultiple]=useState(config.templateIds!==undefined);
  const selectedIds=config.templateIds?.split(',').filter(Boolean)??[];
  const unknown=selectedIds.filter(id=>!list.items.some(item=>item.id===id));
  const choices=[...list.items,...unknown.map(id=>({id,name:w('formUnavailable')}))];
  const answers=parsePrefill(config.answers);
  const raw=expression || !answers;
  return <>
    <Toggle label={w('formAttachMany')} checked={multiple} change={enabled=>{
      setMultiple(enabled);
      change(enabled?{templateIds:selected?.id??''}:{templateId:selectedIds[0]??''});
    }}/>
    {multiple ? <fieldset className="automation-form-group">
      <legend>{w('formAddTemplates')}</legend>
      <div className="automation-checks">{choices.map(form=><Toggle key={form.id} label={form.name}
        checked={selectedIds.includes(form.id)} disabled={!selectedIds.includes(form.id)&&selectedIds.length>=100}
        change={on=>change({templateIds:(on?[...selectedIds,form.id]:selectedIds.filter(id=>id!==form.id)).join(',')})}/>)}</div>
    </fieldset> : <IdField message="formTemplate" options={list.items} value={config.templateId??''} change={templateId=>change({templateId})}/>}
    <TemplateListState list={list}/>
    {!multiple&&selected&&<details className="automation-form-prefill">
      <summary>{w('formPrefill')}</summary>
      <Toggle label={w('formUseExpression')} checked={raw} change={enabled=>{
        setExpression(enabled);
        if (!enabled && !answers) change({templateId:selected.id});
      }}/>
      {raw ? <>
        <Field label={w('formValues')} hint="automation.formValuesHint">
          <textarea dir="ltr" value={config.answers??''} rows={3} maxLength={4000}
            onChange={event=>change({...config,answers:event.currentTarget.value})}/>
        </Field>
        <dl className="automation-form-identifiers">{selected.fields.map(field=><div key={field.id}><dt>{field.label}</dt><dd><code dir="ltr">{field.id}</code></dd></div>)}</dl>
      </> : <AnswerFields fields={selected.fields} answers={answers} validateRequired={false}
        change={(id,value)=>change({...config,answers:staticPrefill({...answers,[id]:value})})}/>}
    </details>}
  </>;
}

export function FormActionFields({action,projectId,config,change}:{
  action:ActionName;projectId:string;config:Config;change:(config:Config)=>void;
}) {
  if (action==='forms.copy') return <CopyFormFields config={config} change={change}/>;
  if (action==='forms.status') return <StatusFormFields projectId={projectId} config={config} change={change}/>;
  return <AttachFormFields projectId={projectId} config={config} change={change}/>;
}
