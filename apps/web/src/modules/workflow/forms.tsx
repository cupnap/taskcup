import { useState, type ReactNode } from 'react';
import {
  actions,
  workflowCoreFields,
  type CustomFieldDefinition,
  type IssueOptions,
  type WorkflowCondition,
  type WorkflowPostFunction,
  type WorkflowProperties,
  type WorkflowValidator,
  type WorkflowEdge,
  type WorkflowScheme,
} from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Field, Input, Notice } from '../../ui/components';
import { newId } from '../../ui/id';
import { usePages } from '../../ui/hooks';
import type {PluginProcessCatalogEntry} from '@taskcup/shared';
import {WorkflowAppRules} from './process-controls';
import {ConstantTranslations} from '../issue-config/ConstantTranslations';
import { IssueDialog } from '../issues/common';
import { ChoiceSelect, MoreChoices, type Choice } from '../screens/controls';
import { useActionLabel } from '../permissions/controls';
import type { Flow, Status } from './diagram';
import { ruleFields, type RuleDirectory } from './rule-controls';
import { ConditionRules, PostFunctionRules, PropertyRules, ValidatorRules } from './rule-forms';
import { NotificationEventSelect } from './notification-event-select';
import { resolutionLabel } from './resolution-label';
import type { WorkflowResolutionChoice, WorkflowTypeChoice } from './scheme-api';

type Submit = (form: FormData) => boolean;
export const workflowFormValue = (form: FormData, key: string) => {
  const item = form.get(key);
  return typeof item === 'string' ? item : '';
};
const selected = (form: FormData, key: string) => form.getAll(key).map(String);
function Form({
  headingKey,
  close,
  submit,
  children,
  remove,
}: {
  headingKey: MessageKey;
  close: () => void;
  submit: Submit;
  children: ReactNode;
  remove?: () => boolean | void;
}) {
  const { t } = useText();
  const [error, setError] = useState<MessageKey>();
  return (
    <IssueDialog title={t(headingKey)} close={close}>
      <form
        className="wf-form"
        onInvalidCapture={event => {
          const panel = (event.target as HTMLElement).closest('details');
          if (panel) panel.open = true;
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (submit(new FormData(event.currentTarget))) close();
          else setError('workflow.invalid');
        }}
      >
        {children}
        {error && (
          <p className="notice error" role="alert">
            {t(error)}
          </p>
        )}
        <div className="wf-actions">
          {remove && (
            <button className="text-btn danger wf-delete" type="button" onClick={() => {
              if (remove() === false) setError('workflow.removeBlocked');
            }}>
              {t('workflow.remove')}
            </button>
          )}
          <button type="button" className="btn" onClick={close}>
            {t('workflow.cancel')}
          </button>
          <button className="btn primary">{t('workflow.apply')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

export function StatusForm({
  status,
  others,
  directory,
  close,
  save,
  remove,
}: {
  status?: Status;
  others: Status[];
  directory: RuleDirectory;
  close: () => void;
  save: (s: Status) => boolean;
  remove?: () => boolean | void;
}) {
  const { t } = useText();
  const [existing, setExisting] = useState('');
  const [translations, setTranslations] = useState(status?.translations ?? {});
  const [properties, setProperties] = useState(status?.properties);
  return (
    <Form
      remove={remove}
      headingKey={status ? 'workflow.editStatus' : 'workflow.newStatus'}
      close={close}
      submit={(form) => {
        const reused = others.find((s) => s.id === existing);
        return save(
          reused ?? {
            id: status?.id ?? newId(),
            name: workflowFormValue(form, 'name').trim(),
            category: workflowFormValue(form, 'category') as Status['category'],
            color: workflowFormValue(form, 'color'),
            translations,
            properties,
          },
        );
      }}
    >
      {!status && others.length > 0 && (
        <Field label={t('workflow.existingStatus')}>
          <select value={existing} onChange={(e) => setExisting(e.target.value)}>
            <option value="">{t('workflow.newDefinition')}</option>
            {others.map((s) => (
              <option key={s.id} value={s.id}>
                {s.displayName ?? s.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      {!existing && (
        <>
          <Input
            required
            maxLength={120}
            label={t('workflow.name')}
            name="name"
            defaultValue={status?.name}
            data-initial-focus
          />
          <ConstantTranslations value={translations} onChange={setTranslations} description={false} />
          <div className="wf-pair">
            <Field label={t('workflow.category')}>
              <select name="category" defaultValue={status?.category ?? 'todo'}>
                {(['todo', 'in_progress', 'done'] as const).map((c) => (
                  <option key={c} value={c}>
                    {t(`workflow.${c}`)}
                  </option>
                ))}
              </select>
            </Field>
            <Input
              type="color"
              name="color"
              label={t('workflow.color')}
              defaultValue={status?.color ?? '#45769b'}
            />
          </div>
          <PropertyRules value={properties} change={setProperties} directory={directory} status />
        </>
      )}
    </Form>
  );
}

export function FlowForm({
  flow,
  scheme,
  types,
  close,
  save,
  remove,
}: {
  flow?: Flow;
  scheme: WorkflowScheme;
  types: WorkflowTypeChoice[];
  close: () => void;
  save: (next: Flow) => boolean;
  remove?: () => boolean | void;
}) {
  const { t } = useText();
  const defaultFlow = scheme.workflows.find((w) => !w.typeIds.length)!;
  const assigned = new Set(scheme.workflows.filter((w) => w.id !== flow?.id).flatMap((w) => w.typeIds));
  const base = flow ?? defaultFlow;
  return (
    <Form
      remove={remove}
      headingKey={flow ? 'workflow.editFlow' : 'workflow.newFlow'}
      close={close}
      submit={(form) => {
        const typeIds = selected(form, 'typeIds');
        if (flow?.id !== defaultFlow.id && !typeIds.length) return false;
        return save({
          ...base,
          id: flow?.id ?? newId(),
          name: workflowFormValue(form, 'name').trim(),
          typeIds,
          initialStatusId: workflowFormValue(form, 'initial'),
        });
      }}
    >
      <Input name="name" label={t('workflow.name')} required maxLength={120} defaultValue={flow?.name} />
      <Field label={t('workflow.initialStatus')}>
        <select name="initial" defaultValue={base.initialStatusId}>
          {scheme.statuses
            .filter((s) => base.statusIds.includes(s.id))
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.displayName ?? s.name}
              </option>
            ))}
        </select>
      </Field>
      {flow?.id === defaultFlow.id ? (
        <p className="muted">{t('workflow.allTypes')}</p>
      ) : (
        <fieldset>
          <legend>{t('workflow.types')}</legend>
          <p className="muted">{t('workflow.createTypeHint')}</p>
          {types.map((type) => (
            <label key={type.id}>
              <input
                type="checkbox"
                name="typeIds"
                value={type.id}
                disabled={assigned.has(type.id)}
                defaultChecked={flow?.typeIds.includes(type.id)}
              />
              {type.name}
            </label>
          ))}
        </fieldset>
      )}
    </Form>
  );
}

export function EdgeForm({
  edge,
  statuses,
  ruleStatuses,
  resolutions,
  priorities,
  directory,
  typeIds,
  fieldPath,
  screenPath,
  notificationEventPath,
  save,
  close,
  remove,
}: {
  edge?: WorkflowEdge;
  statuses: Status[];
  ruleStatuses: Status[];
  resolutions: WorkflowResolutionChoice[];
  priorities: IssueOptions['priorities'];
  directory: RuleDirectory;
  typeIds: string[];
  fieldPath: string;
  screenPath: string;
  notificationEventPath: string;
  save: (e: WorkflowEdge) => boolean;
  close: () => void;
  remove?: () => boolean | void;
}) {
  const { t } = useText();
  const definitions = usePages<CustomFieldDefinition>(fieldPath);
  const screens = usePages<Choice>(screenPath);
  const plugins=usePages<PluginProcessCatalogEntry>(fieldPath.replace(/\/(?:custom-)?fields$/,'/plugin-modules'));
  const [pluginConditions,setPluginConditions]=useState(edge?.pluginConditions);
  const [pluginValidators,setPluginValidators]=useState(edge?.pluginValidators);
  const [pluginPostFunctions,setPluginPostFunctions]=useState(edge?.pluginPostFunctions);
  const [screenId, setScreen] = useState(edge?.screenId ?? '');
  const [notificationEventId, setNotificationEvent] = useState(edge?.notificationEventId ?? '');
  const [conditions, setConditions] = useState<WorkflowCondition[]>(edge?.conditions ?? []);
  const [conditionMode, setConditionMode] = useState(edge?.conditionMode ?? 'all');
  const [validators, setValidators] = useState<WorkflowValidator[]>(edge?.validators ?? []);
  const [postFunctions, setPostFunctions] = useState<WorkflowPostFunction[]>(edge?.postFunctions ?? []);
  const [properties, setProperties] = useState<WorkflowProperties | undefined>(edge?.properties);
  const actionLabel = useActionLabel();
  const currentResolution = workflowResolutionId(resolutions,edge?.resolution);
  const {fields,choices} = transitionFields(definitions.items, edge, typeIds, priorities, resolutions,t);
  const ruleContext = {fields: choices, statuses: ruleStatuses, directory};
  return (
    <Form
      remove={remove}
      headingKey={edge ? 'workflow.editEdge' : 'workflow.newEdge'}
      close={close}
      submit={(form) => {
        const permission = workflowFormValue(form, 'permission') as WorkflowEdge['permission'];
        const resolution = workflowFormValue(form, 'resolution') as WorkflowEdge['resolution'];
        const assignment = workflowFormValue(form, 'assignment') as WorkflowEdge['assignment'];
        return save({
          name: workflowFormValue(form, 'name').trim(),
          from: workflowFormValue(form, 'from') || null,
          to: workflowFormValue(form, 'to'),
          permission: permission || undefined,
          resolution: resolution || undefined,
          assignment: assignment || undefined,
          notificationEventId: notificationEventId || undefined,
          onlyAuthor: form.has('onlyAuthor'),
          onlyAssignee: form.has('onlyAssignee'),
          subtasksDone: form.has('subtasksDone'),
          screenId: screenId || undefined,
          screenFields: screenId ? undefined : selected(form, 'screenFields'),
          requiredFields: selected(form, 'requiredFields'),
          ...(conditions.length && {conditions, conditionMode}),
          ...(validators.length && {validators}),
          ...(postFunctions.length && {postFunctions}),
          ...(properties && {properties}),
          pluginConditions:pluginConditions?.length?pluginConditions:undefined,
          pluginValidators:pluginValidators?.length?pluginValidators:undefined,
          pluginPostFunctions:pluginPostFunctions?.length?pluginPostFunctions:undefined,
        });
      }}
    >
      <Input label={t('workflow.name')} name="name" defaultValue={edge?.name} required maxLength={120} data-initial-focus />
      <div className="wf-pair">
        {(['from', 'to'] as const).map((key) => (
          <Field key={key} label={t(`workflow.${key}`)}>
            <select name={key} defaultValue={edge?.[key] ?? undefined}>
              {key === 'from' && <option value="">{t('workflow.any')}</option>}
              {statuses.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.displayName ?? s.name}
                </option>
              ))}
            </select>
          </Field>
        ))}
      </div>
      <fieldset>
        <legend>{t('workflow.conditions')}</legend>
        <Field label={t('workflow.permission')}>
          <select name="permission" defaultValue={edge?.permission ?? ''}>
            <option value="">{t('workflow.noPermission')}</option>
            {actions.map((a) => (
              <option key={a} value={a}>{actionLabel(a)}</option>
            ))}
          </select>
        </Field>
        {(['onlyAuthor', 'onlyAssignee'] as const).map((key) => (
          <label key={key}>
            <input type="checkbox" name={key} defaultChecked={edge?.[key]} />
            {t(`workflow.${key}`)}
          </label>
        ))}
        <ConditionRules {...ruleContext} rules={conditions} change={setConditions} mode={conditionMode} setMode={setConditionMode} />
        <WorkflowAppRules value={pluginConditions} modules={plugins.items.filter(item=>item.kind==='conditions')} change={setPluginConditions}/>
      </fieldset>
      <fieldset>
        <legend>{t('workflow.validators')}</legend>
        <label>
          <input type="checkbox" name="subtasksDone" defaultChecked={edge?.subtasksDone} />
          {t('workflow.subtasksDone')}
        </label>
        <ChoiceSelect label={t('screens.transitionScreen')} value={screenId} placeholder={t('screens.inlineScreen')}
          choices={screens.items} fallback={t('screens.screenUnavailable')} change={setScreen} />
        <MoreChoices choices={screens} />
        <div className="wf-pair">
          {(['requiredFields', 'screenFields'] as const).map((key) => (
            <div key={key} hidden={key === 'screenFields' && !!screenId}>
              <strong>{t(key === 'requiredFields' ? 'workflow.required' : 'workflow.screen')}</strong>
              {[...fields].map(([id, label]) => (
                <label key={id}>
                  <input type="checkbox" name={key} value={id} defaultChecked={edge?.[key]?.includes(id)} />
                  {label}
                </label>
              ))}
            </div>
          ))}
        </div>
        {definitions.hasMore && (
          <button type="button" className="text-btn" disabled={definitions.busy} onClick={definitions.more}>
            {t('workflow.moreFields')}
          </button>
        )}
        <Notice error={definitions.error} />
        <ValidatorRules {...ruleContext} rules={validators} change={setValidators} />
        <WorkflowAppRules value={pluginValidators} modules={plugins.items.filter(item=>item.kind==='validators')} change={setPluginValidators}/>
      </fieldset>
      <fieldset>
        <legend>{t('workflow.post')}</legend>
        <div className="wf-pair">
          <TransitionAssignment value={edge?.assignment} />
          <Field label={t('workflow.resolution')}>
            <select name="resolution" defaultValue={currentResolution}>
              <option value="">{t('workflow.unchanged')}</option>
              <option value="default">{t('workflow.defaultResolution')}</option>
              {currentResolution && currentResolution !== 'default' && !resolutions.some(({ id }) => id === currentResolution) && (
                <option value={currentResolution}>{t('workflow.missingResolution')}</option>
              )}
              {resolutions.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {resolutionLabel(choice, t)}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <NotificationEventSelect path={notificationEventPath} value={notificationEventId} change={setNotificationEvent} />
        <PostFunctionRules fields={choices} directory={directory} rules={postFunctions} change={setPostFunctions} />
        <WorkflowAppRules value={pluginPostFunctions} offerPolicy={false}
          modules={plugins.items.filter(item=>item.kind==='postFunctions')} change={setPluginPostFunctions}/>
      </fieldset>
      <Notice error={plugins.error}/>
      {plugins.hasMore && <button type="button" className="text-btn" disabled={plugins.busy} onClick={plugins.more}>
        {t('screens.moreChoices')}
      </button>}
      <PropertyRules value={properties} change={setProperties} directory={directory} />
    </Form>
  );
}

function TransitionAssignment({value}: {value?: WorkflowEdge['assignment']}) {
  const {t} = useText();
  return <Field label={t('workflow.assignment')}>
    <select name="assignment" defaultValue={value ?? ''}>
      <option value="">{t('workflow.unchanged')}</option>
      {(['current', 'clear'] as const).map(choice =>
        <option key={choice} value={choice}>{t(`workflow.${choice}`)}</option>,
      )}
    </select>
  </Field>;
}

function transitionFields(definitions:CustomFieldDefinition[],edge:WorkflowEdge|undefined,typeIds:string[],
  priorities:IssueOptions['priorities'], resolutions:WorkflowResolutionChoice[], t:ReturnType<typeof useText>['t'],
) {
  const fields = new Map<string, string>(
    workflowCoreFields.map((key) => {
      if (key === 'resolutionId') return [key, t('workflow.resolution')];
      const name = key === 'assigneeId' ? 'assignee' : key === 'priorityId' ? 'priority' : key;
      return [key, t(`issues.field.${name}`)];
    }),
  );
  for (const field of definitions) {
    if (!field.typeIds.length || typeIds.every((id) => field.typeIds.includes(id)))
      fields.set(field.id, field.name);
  }
  for (const id of [...(edge?.screenFields ?? []), ...(edge?.requiredFields ?? [])])
    if (!fields.has(id)) fields.set(id, t('workflow.unavailableField'));
  return {fields,choices: ruleFields(definitions, fields, {priorities,
    resolutions: resolutions.map(item => ({id: item.id, name: resolutionLabel(item, t)}))}, t)};
}

function workflowResolutionId(resolutions:WorkflowResolutionChoice[], value:WorkflowEdge['resolution']) {
  return resolutions.find(choice => choice.id === value || choice.legacyKey === value)?.id ?? value ?? '';
}
