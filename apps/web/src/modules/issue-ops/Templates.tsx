import {useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import type {IssueType, Project} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {Field, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {useDemoMode} from '../demo/Demo';
import {useIssueOptions} from '../issues/api';
import {operationsPath, type DescriptionTemplate} from './api';

export function useDescriptionTemplates(projectId: string) {
  return useResource<DescriptionTemplate[]>(useDemoMode() ? null : operationsPath(projectId) + '/templates');
}

export function DescriptionTemplatesPage() {
  const {project} = useOutletContext<{project: Project}>();
  const {t} = useText();
  const options = useIssueOptions(project.id);
  const templates = useDescriptionTemplates(project.id);
  const [selected, setSelected] = useState('');
  const types = options.data?.types ?? [];
  const type = types.find(({id}) => id === selected) ?? types.find(({isDefault}) => isDefault) ?? types[0];
  const canSave = project.actions.includes('issue-ops.templates.manage') && !project.archived;
  const error = options.error ?? templates.error;
  return <section className="panel ops-templates stack">
    <h2>{t('issue-ops.templates')}</h2>
    <p className="muted">{t('issue-ops.templatesDescription')}</p>
    <Notice error={error}/>
    {!error && (!templates.data || !options.data) && <Loading/>}
    {type && templates.data && <>
      <Field label={t('issues.field.type')}><select value={type.id} onChange={event => setSelected(event.target.value)}>
        {types.map(type => <option key={type.id} value={type.id}>{type.name}</option>)}
      </select></Field>
      <TemplateForm key={type.id} project={project} type={type} canSave={canSave}
        stored={templates.data.find(({typeId}) => typeId === type.id)?.description ?? ''} onSave={templates.refresh}/>
    </>}
  </section>;
}

function TemplateForm({project, type, canSave, stored, onSave}: {
  project: Project; type: IssueType; canSave: boolean; stored: string; onSave: () => void;
}) {
  const {t} = useText();
  const [draft, setDraft] = useState(stored);
  const task = useTask();
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    void task.run(async () => {
      await command<DescriptionTemplate>(operationsPath(project.id) + '/templates/' + type.id,'PUT',{description:draft});
      onSave();
    }, 'issue-ops.templateSaved');
  }}>
    <Field label={t('issues.field.description')} hint="issue-ops.templateHint">
      <textarea data-initial-focus value={draft} rows={10} maxLength={20000} placeholder={t('issue-ops.templateEmpty')}
        readOnly={!canSave} onChange={event => {task.clear(); setDraft(event.target.value);}}/>
    </Field>
    <Notice error={task.error} success={task.success}/>
    {canSave && <div className="issue-actions issue-actions-end">
      <button className="btn" type="button" disabled={draft === stored || task.busy} onClick={() => setDraft(stored)}>
        {t('issues.cancel')}
      </button>
      <button className="btn primary" type="submit" disabled={draft === stored || task.busy}>{t('issues.save')}</button>
    </div>}
  </form>;
}
