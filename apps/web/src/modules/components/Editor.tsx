import {useEffect, useState, type ReactNode} from 'react';
import {
  componentCreateSchema, componentDefaultAssigneeSchema, componentPatchSchema,
  componentProjectSettingsSchema, type ComponentProjectSettings, type ProjectComponent,
} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {useResource, useTask} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {Dialog} from '../issue-config/controls';
import {issueFormText, useIssueMembers} from '../issues/api';
import {ComponentLeadWarning} from './ComponentLeadWarning';

type EditProps = {path: string; close: () => void; saved: () => void};

function CloseActions({close, busy, children}: {close: () => void; busy: boolean; children: ReactNode}) {
  const {t} = useText();
  return <div className="component-form-actions">
    <button type="button" className="btn" onClick={close} disabled={busy}>{t('issues.cancel')}</button>
    {children}
  </div>;
}

export function ComponentEditor({path, projectId, component, close, saved}: EditProps & {projectId: string; component?: ProjectComponent}) {
  const {t} = useText();
  const task = useTask();
  const [lead, setLead] = useState(component?.leadId ?? '');
  const [assignee, setAssignee] = useState<ProjectComponent['defaultAssignee']>(component?.defaultAssignee ?? 'projectDefault');
  const members = useIssueMembers(projectId);
  const choices = members.items.filter(member => member.active !== false || member.userId === lead);
  const hasCurrentLead = choices.some(member => member.userId === component?.leadId);
  const title = component ? t('components.edit', {name: component.name}) : t('components.create');
  return <Dialog title={title} close={close} busy={task.busy}>
    <form className="component-form" onSubmit={event => {
      event.preventDefault();
      if (task.busy) return;
      const data = new FormData(event.currentTarget);
      const input = {name: issueFormText(data, 'name'), description: issueFormText(data, 'description'), leadId: lead || null, defaultAssignee: assignee};
      void task.run(async () => {
        if (component) await send(path + '/' + component.id, 'PATCH', componentPatchSchema, input);
        else await send(path, 'POST', componentCreateSchema, input);
        saved();
      });
    }}>
      <Input name="name" label={t('components.name')} defaultValue={component?.name} required maxLength={120} data-initial-focus />
      <Field label={t('components.description')}>
        <textarea name="description" rows={3} maxLength={2000} defaultValue={component?.description} />
      </Field>
      <div className="component-form-pair">
        <div>
          <Field label={t('components.lead')}>
            <select value={lead} onChange={event => {
              const value = event.currentTarget.value;
              setLead(value);
              if (!value && assignee === 'componentLead') setAssignee('projectDefault');
            }}>
              <option value="">{t('components.noLead')}</option>
              {component?.leadId && component.leadName && !hasCurrentLead &&
                <option value={component.leadId}>{component.leadName}</option>}
              {choices.map(member => <option key={member.userId} value={member.userId}>{personLabel(member, t)}</option>)}
            </select>
          </Field>
          {members.hasMore && <button type="button" className="text-btn" disabled={members.busy} onClick={members.more}>
            {t('components.leadMore')}
          </button>}
          <Notice error={members.error} />
        </div>
        <div>
          <Field label={t('components.defaultAssignee')}>
            <select value={assignee} onChange={event => setAssignee(componentDefaultAssigneeSchema.parse(event.currentTarget.value))}>
              {componentDefaultAssigneeSchema.options.map(value =>
                <option key={value} value={value} disabled={value === 'componentLead' && !lead}>{t(`components.assignee.${value}`)}</option>)}
            </select>
          </Field>
          {component?.leadUnassignable && component.leadId === lead && assignee === 'componentLead' && <ComponentLeadWarning />}
        </div>
      </div>
      <Notice error={task.error} />
      <CloseActions close={close} busy={task.busy}>
        <button type="submit" className="btn primary" disabled={task.busy}>
          {t(component ? 'issues.save' : 'components.create')}
        </button>
      </CloseActions>
    </form>
  </Dialog>;
}

export function AssignmentSettings({path, projectId, readOnly}: {path: string; projectId: string; readOnly: boolean}) {
  const result = useResource<ComponentProjectSettings>(path);
  useProjectEvents(projectId, event => {
    if (event.type === 'components.changed' && event.payload.operation === 'settings') result.refresh();
  }, result.refresh);
  if (!result.data) return result.error ? <Notice error={result.error} /> : <Loading />;
  return <AssignmentForm path={path} initial={result.data.projectDefaultAssignee} readOnly={readOnly} refresh={result.refresh} />;
}

function AssignmentForm({path, initial, readOnly, refresh}: {
  path: string; initial: ComponentProjectSettings['projectDefaultAssignee']; readOnly: boolean; refresh: () => void;
}) {
  const {t} = useText();
  const task = useTask();
  const [draft, setDraft] = useState<ComponentProjectSettings['projectDefaultAssignee']>();
  const [stored, setStored] = useState(initial);
  useEffect(() => setStored(initial), [initial]);
  const value = draft ?? stored;
  return <form className="component-default panel" onSubmit={event => {
    event.preventDefault();
    if (readOnly || stored === value || task.busy) return;
    void task.run(async () => {
      const result = await send<ComponentProjectSettings>(path, 'PATCH', componentProjectSettingsSchema, {projectDefaultAssignee: value});
      setStored(result.projectDefaultAssignee);
      setDraft(undefined);
      refresh();
    }, 'workspace.saved');
  }}>
    <Field label={t('components.projectDefaultAssignee')} hint="components.projectDefaultHelp">
      <select disabled={readOnly || task.busy} value={value} onChange={event => {
        const selected = componentProjectSettingsSchema.shape.projectDefaultAssignee.parse(event.currentTarget.value);
        task.clear();
        setDraft(selected === stored ? undefined : selected);
      }}>
        <option value="unassigned">{t('components.assignee.unassigned')}</option>
        <option value="projectLead">{t('components.assignee.projectLead')}</option>
      </select>
    </Field>
    {!readOnly && <button type="submit" className="btn" disabled={stored === value || task.busy}>{t('components.saveProjectDefault')}</button>}
    <Notice error={task.error} success={task.success} />
  </form>;
}
