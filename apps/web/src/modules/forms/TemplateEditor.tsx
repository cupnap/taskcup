import {useState,type ChangeEvent} from 'react';
import {
  formAccessSchema,formChoiceKinds,formTemplatePatchSchema,formTemplateSchema,
  type ComponentOption,type CustomFieldDefinition,type FormAnswers,type FormTemplate,type FormTemplateInput,type IssueOptions,type Project,type ReleaseVersionOption,
} from '@taskcup/shared';
import {RequestError,send} from '../../client';
import {useText} from '../../i18n';
import {Field,Input,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {Icon} from '../../ui/icon';
import {componentPath} from '../components/paths';
import {projectFields} from '../customfields/values';
import {Dialog} from '../issue-config/controls';
import {useIssueMembers} from '../issues/api';
import {More} from '../issues/common';
import {projectVersionsPath} from '../releases/VersionPicker';
import {AnswerFields} from './AnswerFields';
import {CollectorSettings} from './CollectorSettings';
import {blankFormField,FieldBuilder} from './FieldBuilder';
import {formsPath} from './paths';
import {formFieldAvailable,isFormReferenceKind} from './ReferenceOptions';

type EditorProps = {template?:FormTemplate;project:Project;options:IssueOptions;close:()=>void;saved:()=>void};

export function TemplateEditor({template,project,options,close,saved}: EditorProps) {
  const {t}=useText();
  const task=useTask();
  const types=options.types.filter(type=>!type.subtask);
  const firstType=types.find(type=>type.isDefault)??types[0];
  const [draft,setDraft]=useState<FormTemplateInput>(()=>{
    if (template) {
      const {id:_,version:__,projectId:___,...form}=template;
      return form;
    }
    return {
      name:'',description:'',typeId:firstType?.id??'',access:'limited',reporterId:null,enabled:true,
      lockOnSubmit:false,collector:null,fields:[
        blankFormField(t('forms.mapping.title'),'text','title',true),
        blankFormField(t('forms.mapping.description'),'textarea','description'),
      ],
    };
  });
  const [preview,setPreview]=useState(false);
  const [previewAnswers,setPreviewAnswers]=useState<FormAnswers>({});
  const custom=usePages<CustomFieldDefinition>(draft.typeId?projectFields(project.id)+'?'+new URLSearchParams({typeId:draft.typeId}):null);
  const hasPeopleFields=draft.fields.some(field=>field.kind==='user'||field.kind==='multiuser');
  const hasMultichoice=draft.fields.some(field=>field.kind==='multiselect'||field.kind==='checkboxes');
  const hasChoiceField=hasMultichoice||draft.fields.some(field=>field.kind==='select'||field.kind==='radio');
  const members=useIssueMembers(draft.access!=='limited'||hasPeopleFields?project.id:undefined);
  const components=usePages<ComponentOption>(hasMultichoice?componentPath(project.id)+'/options':null);
  const versions=usePages<ReleaseVersionOption>(hasChoiceField?projectVersionsPath(project.id)+'/options':null);
  const candidates=members.items.filter(member=>member.active);
  const choicesLoaded=candidates.some(member=>member.userId===draft.reporterId);
  const fieldError=task.error?.startsWith('FORM_FIELD_')&&draft.fields.find(field=>task.error?.endsWith(field.id));
  function update<K extends keyof FormTemplateInput>(field:K,value:FormTemplateInput[K]) {
    setDraft(previous=>({...previous,[field]:value}));
  }
  function changeAccess(event:ChangeEvent<HTMLSelectElement>) {
    const access=formAccessSchema.parse(event.currentTarget.value);
    setDraft(previous=>({...previous,access,
      reporterId:access==='limited'?null:previous.reporterId??project.leadId,
      collector:access==='public'?previous.collector:null,
    }));
  }
  function savedInput() {
    const restrictedField=draft.fields.find(field=>!formFieldAvailable(field.kind,draft.access));
    if (restrictedField) throw new RequestError('FORM_FIELD_ACCESS_'+restrictedField.id,400);
    const fields=draft.fields.find(field=>formChoiceKinds.includes(field.kind)&&!field.options.length);
    if (fields) throw new RequestError('FORM_FIELD_CHOICES_'+fields.id,400);
    const parsed=formTemplateSchema.safeParse(draft);
    if (!parsed.success && parsed.error.issues.some(issue=>issue.path[0]==='collector'))
      throw new RequestError('FORM_COLLECTOR_ORIGINS',400);
    if (!parsed.success) {
      const fieldIssue=parsed.error.issues.find(issue=>issue.path[0]==='fields'&&typeof issue.path[1]==='number');
      const field=fieldIssue&&draft.fields[Number(fieldIssue.path[1])];
      if (field) throw new RequestError('FORM_FIELD_'+(fieldIssue?.path[2]==='condition'?'CONDITION_':'CONFIG_')+field.id,400);
      throw new RequestError('INVALID_INPUT',400);
    }
    return parsed.data;
  }
  const people=candidates.map(member=>({value:member.userId,label:personLabel(member,t)}));
  const componentChoices=components.items.map(({id,name})=>({value:id,label:name}));
  const versionChoices=versions.items.filter(version=>!version.archived).map(({id,name})=>({value:id,label:name}));

  return <Dialog title={template?t('forms.edit'):t('forms.create')} busy={task.busy} close={close}>
    <form className="forms-stack forms-editor" onSubmit={event=>{
      event.preventDefault();
      if (task.busy) return;
      void task.run(async()=>{
        const input=savedInput();
        if (template) await send(formsPath(project.id)+'/'+template.id,'PATCH',formTemplatePatchSchema,{...input,version:template.version});
        else await send(formsPath(project.id),'POST',formTemplateSchema,input);
        saved();
      });
    }}>
      <fieldset className="forms-stack forms-fieldset" disabled={task.busy}>
        <div className="forms-grid">
          <Input label={t('forms.name')} value={draft.name} required maxLength={120} data-initial-focus
            onChange={event=>update('name',event.currentTarget.value)}/>
          <Field label={t('forms.issueType')}>
            <select value={draft.typeId} required onChange={event=>update('typeId',event.currentTarget.value)}>
              {!types.some(type=>type.id===draft.typeId)&&<option value="">{t('forms.choose')}</option>}
              {types.map(type=><option key={type.id} value={type.id}>{type.name}</option>)}
            </select>
          </Field>
        </div>
        <Field label={t('forms.description')}>
          <textarea rows={2} value={draft.description} maxLength={2000} onChange={event=>update('description',event.currentTarget.value)}/>
        </Field>
        <div className="forms-intake-settings">
          <div className="forms-grid">
            <Field label={t('forms.visibility')} hint={draft.access==='public'?'forms.publicPolicyHint':undefined}>
              <select value={draft.access} onChange={changeAccess}>
                {formAccessSchema.options.map(access=><option key={access} value={access}>{t(`forms.access.${access}`)}</option>)}
              </select>
            </Field>
            {draft.access!=='limited'&&<div className="forms-stack forms-tight">
              <Field label={t('forms.reporter')} hint="forms.reporterHint">
                <select value={draft.reporterId??''} required onChange={event=>update('reporterId',event.currentTarget.value||null)}>
                  <option value="">{t('forms.choose')}</option>
                  {!choicesLoaded&&draft.reporterId&&<option value={draft.reporterId}>
                    {draft.reporterId===project.leadId?project.leadName:t('forms.currentReporter')}
                  </option>}
                  {candidates.map(member=><option key={member.userId} value={member.userId}>{personLabel(member,t)}</option>)}
                </select>
              </Field>
              {members.hasMore&&<More more={members.more} busy={members.busy}/>}
              <Notice error={members.error}/>
            </div>}
          </div>
          <div className="forms-checklist">
            <label className="forms-check"><input type="checkbox" checked={draft.enabled}
              onChange={event=>update('enabled',event.currentTarget.checked)}/><span>{t('forms.enabled')}</span></label>
            <label className="forms-check"><input type="checkbox" checked={draft.lockOnSubmit}
              onChange={event=>update('lockOnSubmit',event.currentTarget.checked)}/><span>{t('forms.lockOnSubmit')}</span></label>
          </div>
          {draft.access==='public'&&<CollectorSettings value={draft.collector} onChange={value=>update('collector',value)}/>}
        </div>
        <FieldBuilder fields={draft.fields} customFields={custom.items} access={draft.access} people={people}
          projectId={project.id} typeId={draft.typeId}
          references={{
            priorityId:options.priorities.map(({id,name})=>({value:id,label:name})),
            components:componentChoices,affectedServices:componentChoices,fixVersions:versionChoices,affectedVersions:versionChoices,
          }}
          change={value=>update('fields',value)}/>
        {custom.hasMore&&<button type="button" className="text-btn forms-self-start" disabled={custom.busy}
          onClick={custom.more}>{t('forms.moreFields')}</button>}
        {components.hasMore&&<button type="button" className="text-btn forms-self-start" disabled={components.busy}
          onClick={components.more}>{t('forms.moreComponents')}</button>}
        {versions.hasMore&&<button type="button" className="text-btn forms-self-start" disabled={versions.busy}
          onClick={versions.more}>{t('forms.moreVersions')}</button>}
        {hasPeopleFields&&draft.access==='limited'&&members.hasMore&&<button type="button" className="text-btn forms-self-start"
          disabled={members.busy} onClick={members.more}>{t('forms.morePeople')}</button>}
        <Notice error={custom.error??components.error??versions.error??(hasPeopleFields?members.error:undefined)}/>
      </fieldset>
      <button type="button" className="btn forms-self-start" aria-expanded={preview} onClick={()=>setPreview(value=>!value)}>
        <Icon name="screen"/>{t('forms.preview')}
      </button>
      {fieldError?<p role="alert" className="notice error">{t(
        task.error?.startsWith('FORM_FIELD_CHOICES_')?'forms.addChoices':
          task.error?.startsWith('FORM_FIELD_CONDITION_')?'forms.conditionInvalid':
            task.error?.startsWith('FORM_FIELD_ACCESS_')?
              (isFormReferenceKind(fieldError.kind)?'forms.referenceAccess':'forms.userFieldAccess'):'forms.fieldInvalid',
        {name:fieldError.label},
      )}</p>:<Notice error={task.error}/>}
      <footer className="forms-actions forms-footer">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy||!draft.typeId}>{t('issues.save')}</button>
      </footer>
    </form>
    {preview&&<section className="forms-preview" aria-label={t('forms.preview')}>
      <h3>{draft.name||t('forms.untitled')}</h3>
      {draft.description&&<p className="muted">{draft.description}</p>}
      <form className="forms-stack" onSubmit={event=>event.preventDefault()}>
        {draft.access==='public'&&<Input label={t('forms.email')} type="email"/>}
        <AnswerFields fields={draft.fields.map(field=>({...field,label:field.label||t('forms.fieldName')}))}
          answers={previewAnswers} validateRequired={false}
          change={(id,value)=>setPreviewAnswers(previous=>({...previous,[id]:value}))}/>
      </form>
    </section>}
  </Dialog>;
}
