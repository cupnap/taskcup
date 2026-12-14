import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useOutletContext } from 'react-router-dom';
import {
  customFieldConfigurationSchema, customFieldSchemeAssignmentSchema, customFieldSchemeSchema,
  type CustomFieldConfiguration, type CustomFieldDefinition, type CustomFieldScheme, type IssueConfigType, type Project,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { issueFormText } from '../issues/api';
import { IssueDialog } from '../issues/common';
import { editableValue, PageControls, projectFields } from './values';

type Named = {id: string; name: string; description: string};
type Assignment = {schemeId: string | null; schemeName: string | null};
type Rule = CustomFieldConfiguration['rules'][number];
type Mapping = CustomFieldScheme['mappings'][number];
const configurations = '/custom-fields/configurations';
const schemes = '/custom-fields/schemes';

function NamedOptions({choices,value,fallback}: {choices: readonly Pick<Named,'id'|'name'>[]; value?: string; fallback?: string}) {
  const {t} = useText();
  return <>
    {value && !choices.some(({id}) => id === value) && <option value={value}>{fallback ?? t('customfields.unavailableValue')}</option>}
    {choices.map(({id,name}) => <option key={id} value={id}>{name}</option>)}
  </>;
}

function EditorDialog({title,item,close,save,children,blocked}: {
  title: string; item?: Named; close: () => void; save: (item: Omit<Named,'id'>) => Promise<void>; children: ReactNode; blocked?: boolean;
}) {
  const {t} = useText();
  const task = useTask();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void task.run(() => save({name:issueFormText(data,'name'),description:issueFormText(data,'description')}));
  }
  return <IssueDialog title={title} close={() => {if (!task.busy) close();}}>
    <form className="stack cf-editor" onSubmit={submit}>
      <Input label={t('customfields.itemName')} name="name" maxLength={120} required defaultValue={item?.name}/>
      <Field label={t('customfields.description')}><textarea rows={2} name="description" maxLength={2000} defaultValue={item?.description}/></Field>
      {children}
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('issues.cancel')}</button>
        <button type="submit" className="btn primary" disabled={blocked || task.busy}>{t('issues.save')}</button>
      </div>
    </form>
  </IssueDialog>;
}

function RuleEditor({rule,field,change,remove}: {
  rule: Rule; field?: Pick<CustomFieldDefinition,'kind'|'name'>; change: (next: Rule) => void; remove: () => void;
}) {
  const {t} = useText();
  const renderer = field && ['text','textarea','readonly'].includes(field.kind);
  return <fieldset className="cf-context">
    <legend>{field?.name ?? t('customfields.unavailableValue')}</legend>
    <div className="cf-rule-controls">
      <label className="cf-check"><input type="checkbox" checked={rule.hidden} onChange={(event) =>
        change({...rule,hidden:event.currentTarget.checked,required:event.currentTarget.checked ? undefined : rule.required})}/>
        {t('customfields.hidden')}
      </label>
      {!rule.hidden && !!field && editableValue(field.kind) && <Field label={t('customfields.requirement')}>
        <select value={rule.required === undefined ? '' : String(rule.required)} onChange={(event) => {
          const {value} = event.currentTarget;
          change({...rule,required:value === '' ? undefined : value === 'true'});
        }}>
          <option value="">{t('customfields.inherit')}</option>
          <option value="true">{t('customfields.required')}</option>
          <option value="false">{t('customfields.optional')}</option>
        </select>
      </Field>}
      {renderer && <Field label={t('customfields.renderer')}>
        <select value={rule.renderer ?? ''} onChange={(event) => {
          const {value} = event.currentTarget;
          change({...rule,renderer:value === 'rich' || value === 'plain' ? value : undefined});
        }}>
          <option value="">{t('customfields.inherit')}</option>
          <option value="plain">{t('customfields.renderer.plain')}</option>
          <option value="rich">{t('customfields.renderer.rich')}</option>
        </select>
      </Field>}
    </div>
    <label className="cf-check"><input type="checkbox" checked={rule.description !== undefined}
      onChange={(event) => change({...rule,description:event.currentTarget.checked ? '' : undefined})}/>
      {t('customfields.overrideDescription')}
    </label>
    {rule.description !== undefined && <Field label={t('customfields.description')}>
      <textarea rows={2} maxLength={2000} value={rule.description} onChange={(event) => change({...rule,description:event.currentTarget.value})}/>
    </Field>}
    <button type="button" className="text-btn danger cf-self-start" onClick={remove}>{t('customfields.removeRule')}</button>
  </fieldset>;
}

function ConfigurationEditor({item,close,done}: {item?: CustomFieldConfiguration; close: () => void; done: () => void}) {
  const {t} = useText();
  const [rules,setRules] = useState(item?.rules ?? []);
  const [selected,select] = useState('');
  const fields = usePages<CustomFieldDefinition>('/custom-fields?manage=true');
  const projects = usePages<Project>(fields.items.some((field) => field.ownerProjectId) ? '/projects/settings' : null);
  const names = new Map(projects.items.map((project) => [project.id,project.name]));
  const available = fields.items.filter((field) => !rules.some(({fieldId}) => fieldId === field.id) && field.kind !== 'hidden-switch')
    .map((field) => ({
      id:field.id, name:field.name + ' · ' + (field.ownerProjectId ? names.get(field.ownerProjectId) ?? t('customfields.local') : t('customfields.global')),
    }));
  return <EditorDialog item={item} close={close} title={t(item ? 'customfields.editConfiguration' : 'customfields.addConfiguration')}
    save={async (details) => {
      await send(item ? configurations + '/' + item.id : configurations,item ? 'PATCH' : 'POST',customFieldConfigurationSchema,{...details,rules});
      done();
    }}>
    <fieldset className="cf-context">
      <legend>{t('customfields.rules')}</legend>
      <p className="cf-hint">{t('customfields.rulesHint')}</p>
      {rules.map((rule) => <RuleEditor key={rule.fieldId} rule={rule} field={fields.items.find((field) => field.id === rule.fieldId)}
        change={(next) => setRules(rules.map((item) => item.fieldId === next.fieldId ? next : item))}
        remove={() => setRules(rules.filter(({fieldId}) => fieldId !== rule.fieldId))}/>)}
      <div className="cf-inline-form">
        <Field label={t('customfields.chooseField')}><select value={selected} onChange={(event) => select(event.currentTarget.value)}>
          <option value="">{t('customfields.choose')}</option>
          <NamedOptions choices={available}/>
        </select></Field>
        <button type="button" className="btn" disabled={!selected || rules.length >= 500}
          onClick={() => {setRules([...rules,{fieldId:selected,hidden:false}]);select('');}}>{t('customfields.addRule')}</button>
      </div>
      <PageControls result={fields}/><PageControls result={projects}/>
    </fieldset>
  </EditorDialog>;
}

function SchemeEditor({item,close,done}: {item?: CustomFieldScheme; close: () => void; done: () => void}) {
  const {t} = useText();
  const [mappings,setMappings] = useState(item?.mappings ?? []);
  const [defaultId,setDefaultId] = useState(item?.defaultConfigurationId ?? '');
  const [typeId,setTypeId] = useState('');
  const configs = usePages<CustomFieldConfiguration>(configurations);
  const types = usePages<IssueConfigType>('/admin/issue-config/types');
  const available = types.items.filter((type) => !mappings.some((mapping) => mapping.typeId === type.id));
  function update(mapping: Mapping) {
    setMappings(mappings.map((item) => item.typeId === mapping.typeId ? mapping : item));
  }
  return <EditorDialog item={item} close={close} blocked={!defaultId}
    title={t(item ? 'customfields.editScheme' : 'customfields.addScheme')} save={async (details) => {
      await send(item ? schemes + '/' + item.id : schemes,item ? 'PATCH' : 'POST',customFieldSchemeSchema,{
        ...details,defaultConfigurationId:defaultId,mappings,
      });
      done();
    }}>
    <Field label={t('customfields.defaultConfiguration')}>
      <select required value={defaultId} onChange={(event) => setDefaultId(event.currentTarget.value)}>
        <option value="">{t('customfields.choose')}</option>
        <NamedOptions choices={configs.items} value={defaultId}/>
      </select>
    </Field>
    <PageControls result={configs}/>
    {configs.loaded && !configs.items.length && <p className="cf-hint">
      <Link to="/admin/custom-field-configurations">{t('customfields.createConfigurationFirst')}</Link>
    </p>}
    <fieldset className="cf-context">
      <legend>{t('customfields.typeMappings')}</legend>
      <p className="cf-hint">{t('customfields.mappingsHint')}</p>
      {mappings.map((mapping) => <div className="cf-inline-form" key={mapping.typeId}>
        <Field label={types.items.find(({id}) => id === mapping.typeId)?.name ?? t('customfields.unavailableValue')}>
          <select required value={mapping.configurationId} onChange={(event) => update({...mapping,configurationId:event.currentTarget.value})}>
            <NamedOptions choices={configs.items} value={mapping.configurationId}/>
          </select>
        </Field>
        <button type="button" className="text-btn danger" onClick={() =>
          setMappings(mappings.filter((item) => item.typeId !== mapping.typeId))}>{t('customfields.removeMapping')}</button>
      </div>)}
      <div className="cf-inline-form">
        <Field label={t('issues.field.type')}><select value={typeId} onChange={(event) => setTypeId(event.currentTarget.value)}>
          <option value="">{t('customfields.choose')}</option>
          <NamedOptions choices={available}/>
        </select></Field>
        <button type="button" className="btn" disabled={!defaultId || !typeId || mappings.length >= 150}
          onClick={() => {setMappings([...mappings,{typeId,configurationId:defaultId}]);setTypeId('');}}>{t('customfields.addMapping')}</button>
      </div>
      <PageControls result={types}/>
    </fieldset>
  </EditorDialog>;
}

type Entry = CustomFieldConfiguration | CustomFieldScheme;
function Catalog({kind}: {kind: 'configuration'|'scheme'}) {
  const {t,number} = useText();
  const task = useTask();
  const [version,setVersion] = useState(0);
  const [editor,edit] = useState<Entry|'new'>();
  const [deleting,remove] = useState<Entry>();
  const isConfiguration = kind === 'configuration';
  const path = isConfiguration ? configurations : schemes;
  const result = usePages<Entry>(path,version);
  const title = isConfiguration ? 'customfields.configurations' : 'customfields.schemes';
  const add = isConfiguration ? 'customfields.addConfiguration' : 'customfields.addScheme';
  const reload = () => {edit(undefined);remove(undefined);setVersion((value) => value + 1);};
  return <section className="cf-manage">
    <header className="cf-heading">
      <h2>{t(title)}</h2>
      <button type="button" className="btn primary" onClick={() => edit('new')}><Icon name="plus"/>{t(add)}</button>
    </header>
    <p className="cf-hint">{t(isConfiguration ? 'customfields.configurationsHint' : 'customfields.schemesHint')}</p>
    {!result.loaded && !result.error && <Loading/>}
    {result.loaded && !result.items.length && <p className="empty">{t(isConfiguration ? 'customfields.noConfigurations' : 'customfields.noSchemes')}</p>}
    {!!result.items.length && <ul className="cf-definitions cf-compact">{result.items.map((item) => <li key={item.id}>
      <div className="cf-definition-name"><strong>{item.name}</strong><small>{item.description}</small>
        <small>{'rules' in item ? t('customfields.ruleCount',{count:number(item.rules.length)}) :
          t('customfields.typeCount',{count:number(item.mappings.length)})}</small>
      </div>
      <div className="issue-actions">
        <button type="button" className="text-btn" aria-label={t('customfields.namedManage',{name:item.name})}
          onClick={() => edit(item)}>{t('issues.edit')}</button>
        <button type="button" className="text-btn danger" aria-label={t('customfields.namedDelete',{name:item.name})}
          onClick={() => {task.clear();remove(item);}}>{t('issues.delete')}</button>
      </div>
    </li>)}</ul>}
    <PageControls result={result}/>
    {editor && (isConfiguration ?
      <ConfigurationEditor item={editor !== 'new' && 'rules' in editor ? editor : undefined} close={() => edit(undefined)} done={reload}/> :
      <SchemeEditor item={editor !== 'new' && 'mappings' in editor ? editor : undefined} close={() => edit(undefined)} done={reload}/>)}
    {deleting && <IssueDialog title={t(isConfiguration ? 'customfields.deleteConfiguration' : 'customfields.deleteScheme')}
      close={() => {if (!task.busy) remove(undefined);}}>
      <p>{t('customfields.deleteNamedItem',{name:deleting.name})}</p>
      <Notice error={task.error}/>
      <div className="issue-actions issue-actions-end">
        <button type="button" className="btn" disabled={task.busy} onClick={() => remove(undefined)}>{t('issues.cancel')}</button>
        <button type="button" className="btn issue-delete-button" disabled={task.busy}
          onClick={() => void task.run(async () => {await command(path + '/' + deleting.id,'DELETE');reload();})}>{t('issues.delete')}</button>
      </div>
    </IssueDialog>}
  </section>;
}

export function FieldSchemeCatalog({kind}: {kind: 'configuration'|'scheme'}) {
  const {user} = useSession();
  return user?.actions?.includes('customfields.global') ? <Catalog key={kind} kind={kind}/> : <Notice error="FORBIDDEN"/>;
}

function ProjectAssignment({project}: {project: Project}) {
  const {t} = useText();
  const task = useTask();
  const {user} = useSession();
  const path = projectFields(project.id) + '/scheme';
  const assignment = useResource<Assignment>(path);
  const canAssign = user?.actions?.includes('customfields.global') && !project.archived;
  const schemes = usePages<Named>(canAssign ? path + '/options' : null);
  const [draft,setDraft] = useState<string>();
  const selected = draft ?? assignment.data?.schemeId ?? '';
  return <section className="cf-manage">
    <header className="cf-heading"><h2>{t('customfields.projectScheme')}</h2></header>
    <p className="cf-hint">{t('customfields.projectSchemeHint')}</p>
    {!assignment.data && !assignment.error && <Loading/>}
    <Notice error={assignment.error}/>
    {assignment.data && !canAssign && <p>{assignment.data.schemeName ?? t('customfields.baselineBehavior')}</p>}
    {assignment.data && canAssign && <form className="cf-assignment stack" onSubmit={(event) => {
      event.preventDefault();
      void task.run(async () => {
        await send(path,'PUT',customFieldSchemeAssignmentSchema,{schemeId:selected || null});
        assignment.refresh();
      },'workspace.saved');
    }}>
      <Field label={t('customfields.projectScheme')}>
        <select value={selected} onChange={(event) => {task.clear();setDraft(event.currentTarget.value);}}>
          <option value="">{t('customfields.baselineBehavior')}</option>
          <NamedOptions choices={schemes.items} value={selected} fallback={assignment.data.schemeName ?? undefined}/>
        </select>
      </Field>
      <PageControls result={schemes}/>
      <div className="issue-actions">
        <button type="submit" className="btn primary"
          disabled={task.busy || selected === (assignment.data.schemeId ?? '')}>{t('issues.save')}</button>
      </div>
      <Notice error={task.error} success={task.success}/>
    </form>}
  </section>;
}

export function ProjectFieldScheme() {
  const {project} = useOutletContext<{project: Project}>();
  if (!project.actions.includes('customfields.manage')) return <Notice error="FORBIDDEN"/>;
  return <ProjectAssignment key={project.id} project={project}/>;
}
