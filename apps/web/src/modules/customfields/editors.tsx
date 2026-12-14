import { useRef, useState, type FormEvent } from 'react';
import {pluginText,
  customFieldContextSchema, customFieldDefinitionSchema, customFieldKindSchema, customFieldPatchSchema, editorRendererSchema, isCustomTextField,
  type CustomFieldContext, type CustomFieldDefinition, type CustomFieldKind, type CustomFieldOption, type CustomFieldTransfer,
  type IssueOptions, type PluginFieldType, type Project,
} from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { newId } from '../../ui/id';
import { IssueDialog } from '../issues/common';
import { DeleteFieldValues } from './transfers';
import {
  editableValue, PageControls, projectFields, readFields, ReferencePages,
  usePeople, useReferenceDirectories, usesChoices, usesPeople, ValueInput,
} from './values';

type Scope = {projectIds: string[]; typeIds: string[]};
function TypeOptions({project,selection,change}: {
  project: Pick<Project,'id'|'name'>; selection: string[]; change: (id: string,checked: boolean) => void;
}) {
  const options = useResource<IssueOptions>('/projects/' + project.id + '/issue-options');
  return <fieldset className="cf-context"><legend>{project.name}</legend>
    {options.data?.types.map((type) => <label key={type.id}><input type="checkbox" checked={selection.includes(type.id)}
      onChange={(event) => change(type.id,event.currentTarget.checked)}/>{type.name}</label>)}
    {!options.data && !options.error && <Loading/>}<Notice error={options.error}/>
  </fieldset>;
}

function ContextScope({project,scope,change}: {project?: Project; scope: Scope; change: (scope: Scope) => void}) {
  const {t} = useText();
  const [allProjects,setAllProjects] = useState(!scope.projectIds.length);
  const [allTypes,setAllTypes] = useState(!scope.typeIds.length);
  const [typeProject,setTypeProject] = useState('');
  const projects = usePages<Project>(project ? null : '/projects/settings');
  const current = projects.items.find((item) => item.id === typeProject) ?? projects.items[0];
  const selected = scope.projectIds.map((id) => projects.items.find((item) => item.id === id) ?? {id,name:t('customfields.unavailableValue')});
  const typesIn = project ? [project] : allProjects ? current ? [current] : [] : selected;
  return <fieldset className="cf-context"><legend>{t('customfields.scope')}</legend>
    {!project && <>
      <label><input type="checkbox" checked={allProjects} onChange={(event) => {
        setAllProjects(event.currentTarget.checked); change({projectIds:[],typeIds:[]}); setAllTypes(true);
      }}/>{t('customfields.allProjects')}</label>
      {!allProjects && <Field label={t('customfields.projectContext')} hint="customfields.multiHint">
        <select multiple required value={scope.projectIds} onChange={(event) => {
          change({projectIds:[...event.currentTarget.selectedOptions].map(({value}) => value),typeIds:[]});
          setAllTypes(true);
        }}>
          {[...projects.items,...selected.filter((item) => !projects.items.some(({id}) => item.id === id))].map(({id,name}) =>
            <option key={id} value={id}>{name}</option>)}
        </select>
      </Field>}
    </>}
    <label><input type="checkbox" checked={allTypes} onChange={(event) => {
      setAllTypes(event.currentTarget.checked);
      if (event.currentTarget.checked) change({...scope,typeIds:[]});
    }}/>{t('customfields.allTypes')}</label>
    {!project && allProjects && !allTypes && <Field label={t('issues.field.project')}>
      <select value={current?.id ?? ''} onChange={(event) => setTypeProject(event.currentTarget.value)}>
        {projects.items.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
      </select>
    </Field>}
    {!allTypes && typesIn.map((item) => <TypeOptions key={item.id} project={item} selection={scope.typeIds} change={(id,checked) =>
      change({...scope,typeIds:checked ? [...scope.typeIds,id] : scope.typeIds.filter((type) => type !== id)})}/>)}
    {!allTypes && <input type="hidden" name="limitedTypes" value="1"/>}
    {!project && (!allProjects || !allTypes) && <PageControls result={projects}/>}
  </fieldset>;
}

function OptionInputs({kind,options,change,remove}: {
  kind: CustomFieldKind; options: CustomFieldOption[]; change: (options: CustomFieldOption[]) => void; remove: (option: CustomFieldOption) => boolean;
}) {
  const {t,number} = useText();
  const roots = options.filter((option) => !option.parentId);
  const inputs = useRef(new Map<string,HTMLInputElement>());
  const addRoot = useRef<HTMLButtonElement>(null);
  function focus(id?: string) {
    requestAnimationFrame(() => (id ? inputs.current.get(id) : addRoot.current)?.focus());
  }
  const update = (id: string, changes: Partial<CustomFieldOption>) =>
    change(options.map((option) => option.id === id ? {...option,...changes} : option));
  function add(parentId?: string) {
    const id = newId();
    change([...options,{id,name:'',...(parentId ? {parentId} : {})}]);
    focus(id);
  }
  function row(option: CustomFieldOption, index: number, siblings: CustomFieldOption[]) {
    const {id,name,disabled} = option;
    function move(offset: number) {
      const reordered = options.slice();
      const from = options.indexOf(option);
      const to = options.indexOf(siblings[index + offset]!);
      [reordered[from],reordered[to]] = [reordered[to]!,reordered[from]!];
      change(reordered);
    }
    return <div className="cf-option-row" key={id}>
      <input aria-label={t('customfields.optionNumber',{number:number(options.indexOf(option)+1)})}
        ref={(element) => {if (element) inputs.current.set(id,element); else inputs.current.delete(id);}}
        value={name} required maxLength={120} onChange={(event) => update(id,{name:event.currentTarget.value})}/>
      <div className="issue-actions">
        <label className="cf-check">
          <input type="checkbox" checked={!!disabled} onChange={(event) => update(id,{disabled:event.currentTarget.checked})}/>
          {t('customfields.disabled')}
        </label>
        <button type="button" className="btn cf-option-move" disabled={!index}
          aria-label={t('customfields.moveUp',{name})} onClick={() => move(-1)}>{t('customfields.up')}</button>
        <button type="button" className="btn cf-option-move" disabled={index === siblings.length-1}
          aria-label={t('customfields.moveDown',{name})} onClick={() => move(1)}>{t('customfields.down')}</button>
        <button type="button" className="text-btn danger" aria-label={t('customfields.removeOption',{name})}
          onClick={() => {
            if (remove(option)) return;
            change(options.filter((item) => item.id !== id && item.parentId !== id));
            focus(siblings[index + 1]?.id ?? siblings[index - 1]?.id ?? option.parentId);
          }}>{t('issues.delete')}</button>
      </div>
    </div>;
  }
  return <fieldset className="cf-context"><legend>{t('customfields.options')}</legend>
    {roots.map((option,index) => {
      const children = options.filter((child) => child.parentId === option.id);
      return <div className="cf-option-branch" key={option.id}>
        {row(option,index,roots)}
        {kind === 'cascade' && <div className="cf-option-children">
          {children.map((child,i) => row(child,i,children))}
          <button type="button" className="text-btn" disabled={options.length >= 300 || !option.name.trim()}
            aria-label={t('customfields.namedAddChild',{name:option.name})} onClick={() => add(option.id)}>
            {t('customfields.addChild')}
          </button>
        </div>}
      </div>;
    })}
    <button type="button" ref={addRoot} className="text-btn" disabled={options.length >= 300} onClick={() => add()}>{t('customfields.addOption')}</button>
  </fieldset>;
}
type EditorProps = {
  project?: Project; definition?: CustomFieldDefinition;
  context?: {path: string; initial?: CustomFieldContext};
  done: () => void; close: () => void; transferQueued: (job: CustomFieldTransfer) => void;
};
const appTypeValue = (type:PluginFieldType) => type.pluginKey+'/'+type.key;
export function FieldEditor({project,definition,context,done,close,transferQueued}: EditorProps) {
  const {t,locale} = useText();
  const task = useTask();
  const initial = context ? context.initial : definition;
  const [kind,setKind] = useState<CustomFieldKind>(definition?.kind ?? 'text');
  const [pluginType,setPluginType] = useState(definition?.pluginType ?? undefined);
  const [renderer,setRenderer] = useState(definition?.renderer ?? 'rich');
  const [defaultValue,setDefaultValue] = useState<unknown>(initial?.defaultValue);
  const [confirmLoss,setConfirmLoss] = useState(false);
  const [options,setOptions] = useState<CustomFieldOption[]>(() => initial?.options ?? []);
  const [scope,setScope] = useState<Scope>(() => ({projectIds:initial?.projectIds ?? [],typeIds:initial?.typeIds ?? []}));
  const directory = usePeople(project?.id,usesPeople(kind));
  const refs = useReferenceDirectories(project?.id,[kind],!project || project.actions.includes('permissions.manage'));
  const choice = usesChoices(kind);
  const isText = isCustomTextField(kind);
  const losesFormatting = isText && !context && !!definition && (definition.renderer ?? 'rich') === 'rich' && renderer === 'plain';
  const path = context?.path ?? (project ? projectFields(project.id) : '/custom-fields');
  const appTypes = usePages<PluginFieldType>(definition || context ? null : path+'/plugin-types');
  const appPreview = pluginType?.display === 'code' || pluginType?.display === 'badge' || !!pluginType?.edit;
  const title = context ? context.initial ? 'customfields.editContext' : 'customfields.addContext' : definition ? 'customfields.edit' : 'customfields.create';
  async function save(form: FormData) {
    if (form.has('limitedTypes') && !scope.typeIds.length) return;
    const draft = {
      ...scope,
      name:form.get('name'),
      options:choice ? options : [],
      defaultValue:readFields(form).default ?? null,
    };
    const editing = initial ? path + '/' + initial.id : path;
    const method = initial ? 'PATCH' : 'POST';
    if (context) await send(editing,method,customFieldContextSchema,draft);
    else {
      const input = {...draft, kind, required:form.has('required'), description:form.get('description'), helpText:form.get('helpText'),
        ...(isText && {renderer}),...(pluginType && !definition && {pluginType:{pluginKey:pluginType.pluginKey,key:pluginType.key}})};
      if (definition) await send(editing, 'PATCH', customFieldPatchSchema, {
        ...input,...(losesFormatting && confirmLoss && {confirmLoss:true}),expectedRevision:definition.pluginRevision ?? undefined,
      });
      else await send(editing, 'POST', customFieldDefinitionSchema, input);
    }
    done();
  }
  const [typeMissing,setTypeMissing] = useState(false);
  const [dirty,setDirty] = useState(false);
  const [saveBeforeTransfer,setSaveBeforeTransfer] = useState(false);
  const [removing,setRemoving] = useState<CustomFieldOption>();
  function queueRemoval(option: CustomFieldOption) {
    if (!initial?.options.some(item => item.id === option.id)) return false;
    if (dirty) setSaveBeforeTransfer(true);
    else setRemoving(option);
    return true;
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const missing = form.has('limitedTypes') && !scope.typeIds.length;
    setTypeMissing(missing);
    if (!missing) void task.run(() => save(form));
  }
  function chooseType(value:string) {
    const type=appTypes.items.find(item=>appTypeValue(item)===value);
    setPluginType(type);
    setKind(type?.kind ?? customFieldKindSchema.parse(value));
    setRenderer(type?.display === 'code' || type?.display === 'badge' || type?.edit ? 'plain' : 'rich');
    setDefaultValue(null);
  }
  return <><IssueDialog title={t(title)} close={() => {if (!task.busy) close();}}>
    <form className="stack cf-editor" onSubmit={submit} onChange={() => setDirty(true)}>
      <Input label={t(context ? 'customfields.contextName' : 'customfields.name')} name="name" maxLength={120} required defaultValue={initial?.name}/>
      {!context && <>
        <Field label={t('customfields.kind')}><select disabled={!!definition} value={pluginType ? appTypeValue(pluginType) : kind}
          onChange={(event) => chooseType(event.currentTarget.value)}>
          {customFieldKindSchema.options.map((item) => <option key={item} value={item}>{t(`customfields.kind.${item}`)}</option>)}
          {definition?.pluginType && <option value={appTypeValue(definition.pluginType)}>{pluginText(definition.pluginType.title, locale)}</option>}
          {!!appTypes.items.length && <optgroup label={t('customfields.pluginKinds')}>{appTypes.items.map(item=>
            <option key={appTypeValue(item)} value={appTypeValue(item)}>{pluginText(item.title, locale)}</option>)}</optgroup>}
        </select></Field>
        {!definition && <PageControls result={appTypes} label={t('customfields.morePluginKinds')}/>}
        <Field label={t('customfields.description')}><textarea rows={2} name="description" maxLength={2000}
          defaultValue={definition?.description}/></Field>
        <Field label={t('customfields.helpText')} hint="customfields.helpTextHint"><textarea rows={2} name="helpText" maxLength={2000}
          defaultValue={definition?.helpText}/></Field>
      </>}
      {choice && <OptionInputs kind={kind} options={options} remove={queueRemoval} change={next => {setOptions(next);setDirty(true);}}/>}
      {!context && isText && !appPreview && <Field label={t('customfields.fieldRenderer')}><select value={renderer} onChange={(event) => {
        const current = event.currentTarget.form;
        if (current) setDefaultValue(readFields(new FormData(current)).default);
        setRenderer(editorRendererSchema.parse(event.currentTarget.value));
        setConfirmLoss(false);
      }}>
        <option value="rich">{t('editor.renderer.rich')}</option>
        <option value="plain">{t('editor.renderer.plain')}</option>
      </select></Field>}
      {losesFormatting && <div className="cf-conversion">
        <p>{t('customfields.formattingLoss')}</p>
        <label className="cf-check"><input type="checkbox" checked={confirmLoss} required
          onChange={(event) => setConfirmLoss(event.currentTarget.checked)}/>{t('customfields.confirmFormattingLoss')}</label>
      </div>}
      <ValueInput key={kind + '-' + renderer + '-' + (pluginType ? appTypeValue(pluginType) : '')}
        field={{id:'default',name:t('customfields.default'),kind,required:false,options,renderer,pluginType}}
        projectId={project?.id} configuredDefault value={defaultValue} people={directory.items} references={refs.references}/>
      <PageControls result={directory}/><ReferencePages result={refs}/>
      {!context && editableValue(kind) &&
        <label className="cf-check"><input type="checkbox" name="required" defaultChecked={definition?.required}/>{t('customfields.required')}</label>}
      <ContextScope project={project} scope={scope} change={(next) => {setScope(next);setTypeMissing(false);setDirty(true);}}/>
      {typeMissing && <p role="alert" className="notice error">{t('customfields.selectType')}</p>}
      {saveBeforeTransfer && <p role="status">{t('customfields.saveBeforeTransfer')}</p>}
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button className="btn primary" disabled={task.busy || (losesFormatting && !confirmLoss)}>{t('issues.save')}</button>
      </div>
    </form>
  </IssueDialog>
  {removing && definition && <DeleteFieldValues path={project ? projectFields(project.id) : '/custom-fields'}
    fieldId={definition.id} name={removing.name} choices={options.filter(item =>
      item.id !== removing.id && item.parentId === removing.parentId && !item.disabled)}
    request={{operation:'delete-option', optionId:removing.id, contextId:context?.initial?.id, targetId:null}}
    close={() => setRemoving(undefined)} queued={transferQueued}/>}
  </>;
}
