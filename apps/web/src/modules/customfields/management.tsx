import { useCallback, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import {pluginText, type CustomFieldContext, type CustomFieldDefinition, type CustomFieldTransfer, type IssueOptions, type Project } from '@taskcup/shared';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueDialog } from '../issues/common';
import { FieldEditor } from './editors';
import { FieldDecision, type FieldDecisionKind } from './closed-field';
import { DeleteFieldValues, FieldTransfers } from './transfers';
import { PageControls, projectFields } from './values';

type Editor = CustomFieldContext | 'new';
function Contexts({project,field,close,queued}: {project?: Project; field: CustomFieldDefinition; close: () => void; queued: (job: CustomFieldTransfer) => void}) {
  const {t,number} = useText();
  const [version,setVersion] = useState(0);
  const [editor,setEditor] = useState<Editor>();
  const [deleting,setDeleting] = useState<CustomFieldContext>();
  const fieldsPath = project ? projectFields(project.id) : '/custom-fields';
  const path = fieldsPath + '/' + field.id + '/contexts';
  const contexts = usePages<CustomFieldContext>(path,version);
  function reload() {
    setEditor(undefined);
    setDeleting(undefined);
    setVersion((value) => value + 1);
  }
  if (editor) return <FieldEditor project={project} definition={field}
    context={{path,initial:editor === 'new' ? undefined : editor}} close={() => setEditor(undefined)} done={reload} transferQueued={queued}/>;
  if (deleting) return <DeleteFieldValues path={fieldsPath} fieldId={field.id} name={deleting.name}
    request={{operation:'delete-context', contextId:deleting.id, targetId:null}}
    choices={field.options.filter(option => !option.disabled && !option.parentId)}
    close={() => setDeleting(undefined)} queued={queued}/>;
  return <IssueDialog title={t('customfields.contextsFor',{name:field.name})} close={close}>
    <div className="cf-manage">
      <div className="cf-heading"><p className="cf-hint">{t('customfields.contextsHint')}</p>
        <button type="button" className="btn primary" onClick={() => setEditor('new')}>{t('customfields.addContext')}</button>
      </div>
      {!contexts.loaded && !contexts.error && <Loading/>}
      {contexts.loaded && !contexts.items.length && <p className="empty">{t('customfields.noContexts')}</p>}
      {!!contexts.items.length && <ul className="cf-definitions cf-compact">{contexts.items.map((context) => <li key={context.id}>
        <div className="cf-definition-name"><strong>{context.name}</strong>
          <small>{project ? project.name : context.projectIds.length
            ? t('customfields.projectCount',{count:number(context.projectIds.length)}) : t('customfields.allProjects')}</small>
          <small>{context.typeIds.length ? t('customfields.typeCount',{count:number(context.typeIds.length)}) : t('customfields.allTypes')}</small>
        </div>
        <div className="issue-actions">
          <button type="button" className="text-btn" onClick={() => setEditor(context)}>{t('issues.edit')}</button>
          <button type="button" className="text-btn danger" onClick={() => setDeleting(context)}>{t('issues.delete')}</button>
        </div>
      </li>)}</ul>}
      <PageControls result={contexts}/>
    </div>
  </IssueDialog>;
}

type Visibility = {reason: 'visible' | 'context' | 'hidden' | 'source'};
function VisibilityHelp({project,field,close}: {project: Project; field: CustomFieldDefinition; close: () => void}) {
  const {t} = useText();
  const options = useResource<IssueOptions>('/projects/' + project.id + '/issue-options');
  const [selected,setSelected] = useState<string>();
  const type = selected ?? options.data?.types.find((item) => item.isDefault)?.id ?? options.data?.types[0]?.id;
  const visibility = useResource<Visibility>(type ? projectFields(project.id) + '/' + field.id + '/visibility?typeId=' + type : null);
  return <IssueDialog title={t('customfields.visibilityFor',{name:field.name})} close={close}>
    <div className="stack">
      {!options.data && !options.error && <Loading/>}
      <Notice error={options.error}/>
      {options.data && <Field label={t('issues.field.type')}>
        <select value={type ?? ''} onChange={(event) => setSelected(event.currentTarget.value)}>
          {options.data.types.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>}
      {options.data && !type && <p className="cf-hint">{t('customfields.noTypes')}</p>}
      {type && !visibility.data && !visibility.error && <Loading/>}
      <Notice error={visibility.error}/>
      {visibility.data && <p role="status" className="cf-visibility">
        {t(`customfields.visibility.${visibility.data.reason}`)}
      </p>}
    </div>
  </IssueDialog>;
}

function Management({project}: {project?: Project}) {
  const {t,locale} = useText();
  const [version,setVersion] = useState(0);
  const [editor,setEditor] = useState<CustomFieldDefinition|'new'>();
  const [deleting,setDeleting] = useState<CustomFieldDefinition>();
  const [contexts,setContexts] = useState<CustomFieldDefinition>();
  const [visibility,setVisibility] = useState<CustomFieldDefinition>();
  const [decision,setDecision] = useState<{kind: FieldDecisionKind; field: CustomFieldDefinition}>();
  const path = project ? projectFields(project.id) : '/custom-fields';
  const editable = !project || project.actions.includes('customfields.manage');
  const fields = usePages<CustomFieldDefinition>(editable && project ? path + '?manage=true' : path,version);
  const [latest, setLatest] = useState<CustomFieldTransfer>();
  const reload = useCallback(() => setVersion(value => value + 1), []);
  const queued = (job: CustomFieldTransfer) => {
    setLatest(job);
    setEditor(undefined);
    setDeleting(undefined);
    setContexts(undefined);
  };
  const create = editable && <button type="button" className="btn primary" onClick={() => setEditor('new')}><Icon name="plus"/>{t('customfields.create')}</button>;
  return <section className="cf-manage">
    {project
      ? <header className="cf-heading"><h2>{t('customfields.fields')}</h2>{create}</header>
      : <Title title={t('customfields.fields')}>{create}</Title>}
    {editable && <FieldTransfers path={path} latest={latest} reload={reload} dismiss={() => setLatest(undefined)}/>}
    {!fields.loaded && !fields.error && <Loading/>}
    {fields.loaded && !fields.items.length && <p className="empty">{t('customfields.noFields')}</p>}
    {!!fields.items.length && <ul className="cf-definitions">{fields.items.map((field) => {
      const writable = editable && (!project || field.ownerProjectId === project.id);
      return <li key={field.id}>
        <div className="cf-definition-name">
          <strong>{field.name}</strong>
          <small>{pluginText(field.pluginType?.title, locale) ?? t(`customfields.kind.${field.kind}`)}</small>
          {field.description && <small>{field.description}</small>}
          {field.sourceClosed && <small>{t('customfields.sourceClosed')}</small>}
          {field.rulesUnconfirmed && <small>{t('customfields.rulesUnconfirmed')}</small>}
        </div>
        <small>{t(field.required ? 'customfields.required' : 'customfields.optional')}</small>
        <small>{t(field.ownerProjectId ? 'customfields.local' : 'customfields.global')}</small>
        <div className="issue-actions">
          {writable && <>
            <button className="text-btn" type="button" aria-label={t('customfields.namedEdit',{name:field.name})}
              onClick={() => setEditor(field)}>{t('issues.edit')}</button>
            <button className="text-btn" type="button" aria-label={t('customfields.contextsFor',{name:field.name})}
              onClick={() => setContexts(field)}>{t('customfields.contexts')}</button>
            <button className="text-btn danger" type="button" aria-label={t('customfields.namedDelete',{name:field.name})}
              onClick={() => setDeleting(field)}>{t('issues.delete')}</button>
          </>}
          {field.sourceClosed?.canShow && <button className="text-btn" type="button" aria-label={t('customfields.namedShowAgain',{name:field.name})}
            onClick={() => setDecision({kind:'show-again',field})}>{t('customfields.showAgain')}</button>}
          {field.rulesUnconfirmed && !field.sourceClosed && <button className="text-btn" type="button" aria-label={t('customfields.namedConfirmRules',{name:field.name})}
            onClick={() => setDecision({kind:'confirm-rules',field})}>{t('customfields.confirmRules')}</button>}
          {project && editable && <button className="text-btn" type="button" aria-label={t('customfields.visibilityFor',{name:field.name})}
            onClick={() => setVisibility(field)}>{t('customfields.visibility')}</button>}
        </div>
      </li>;
    })}</ul>}
    <PageControls result={fields}/>
    {editor && <FieldEditor project={project} definition={editor === 'new' ? undefined : editor} close={() => setEditor(undefined)}
      done={() => {setEditor(undefined);reload();}} transferQueued={queued}/>}
    {contexts && <Contexts project={project} field={contexts} close={() => setContexts(undefined)} queued={queued}/>}
    {project && visibility && <VisibilityHelp project={project} field={visibility} close={() => setVisibility(undefined)}/>}
    {decision && <FieldDecision {...decision} path={path} close={() => setDecision(undefined)} done={() => {setDecision(undefined);reload();}}/>}
    {deleting && <DeleteFieldValues path={path} fieldId={deleting.id} name={deleting.name}
      request={{operation:'delete-field'}} close={() => setDeleting(undefined)} queued={queued}/>}
  </section>;
}

export function GlobalFields() {
  const {user} = useSession();
  return user?.actions?.includes('customfields.global') ? <Management/> : <Notice error="FORBIDDEN"/>;
}
export function ProjectFields() {
  const {project} = useOutletContext<{project: Project}>();
  return <Management key={project.id} project={project}/>;
}
