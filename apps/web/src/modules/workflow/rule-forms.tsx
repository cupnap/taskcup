import {useRef, useState} from 'react';
import {
  actions, workflowDateOperators, workflowPropertyActions, workflowTransitionPropertyActions, type WorkflowCondition, type WorkflowPostFunction,
  type WorkflowPrincipal, type WorkflowProperties, type WorkflowValidator,
} from '@taskcup/shared';
import {useText} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {Field, Input} from '../../ui/components';
import {useActionLabel} from '../permissions/controls';
import {ChoiceSelect, type Choice} from '../screens/controls';
import {
  LevelRulePicker, PermissionOptions, PrincipalControls, ReferencePicker, RuleFieldPicker, RuleList, RulePanel, RuleValue,
  type RuleDirectory, type RuleField,
} from './rule-controls';

type Conditions = WorkflowCondition['kind'];
type Validators = WorkflowValidator['kind'];
type PostFunctions = WorkflowPostFunction['kind'];
type RuleContext = {fields: RuleField[]; statuses: Statuses; directory: RuleDirectory};
type Statuses = readonly Choice[];

const conditionKinds = ['principal', 'field-value', 'previous-status', 'subtasks-in-status', 'hidden'] as const satisfies readonly Conditions[];
const validatorKinds = ['regex', 'date-compare', 'user-permission', 'previous-status', 'field-changed', 'children-done'] as const satisfies readonly Validators[];
const postKinds = ['set-field', 'copy-field', 'clear-field', 'assign', 'security-level', 'event', 'webhook'] as const satisfies readonly PostFunctions[];
const emptyPrincipal = (): WorkflowPrincipal => ({kind: 'role', id: 'admin'});
const getDateFields = (fields: readonly RuleField[]) => fields.filter(({kind}) => kind === 'date' || kind === 'datetime');

function makeCondition(kind: Conditions, {fields, statuses}: RuleContext): WorkflowCondition {
  switch (kind) {
    case 'principal': return {kind, principal: emptyPrincipal()};
    case 'field-value': return {kind, field: fields[0]?.id ?? '', value: null};
    case 'previous-status': return {kind, statusId: statuses[0]?.id ?? ''};
    case 'subtasks-in-status': return {kind, statusIds: statuses.slice(0, 1).map(status => status.id)};
    case 'hidden': return {kind};
  }
}

function makeValidator(kind: Validators, {fields, statuses}: RuleContext): WorkflowValidator {
  switch (kind) {
    case 'regex': return {kind, field: fields.find(field => field.kind === 'text')?.id ?? '', pattern: ''};
    case 'date-compare': return {kind, field: getDateFields(fields)[0]?.id ?? '',
      operator: 'on-or-after', target: {kind: 'today'}};
    case 'user-permission': return {kind, field: fields.find(field => field.kind === 'user')?.id ?? '', action: 'issue.transition'};
    case 'previous-status': return {kind, statusId: statuses[0]?.id ?? ''};
    case 'field-changed': return {kind, field: fields[0]?.id ?? ''};
    case 'children-done': return {kind};
  }
}

function makePostFunction(kind: PostFunctions, fields: readonly RuleField[]): WorkflowPostFunction {
  const field = fields[0]?.id ?? '';
  switch (kind) {
    case 'set-field': return {kind, field, value: null};
    case 'copy-field': return {kind, field, source: fields[1]?.id ?? field};
    case 'clear-field': return {kind, field: fields.find(item => item.id === 'dueDate')?.id ?? field};
    case 'assign': return {kind, source: 'current'};
    case 'security-level': return {kind, levelId: null};
    case 'event': return {kind, name: ''};
    case 'webhook': return {kind, subscriptionId: ''};
  }
}

function PreviousStatus<T extends Extract<WorkflowCondition,{kind:'previous-status'}>>({
  rule, change, statuses,
}: {rule: T; change: (rule: T) => void; statuses: Statuses}) {
  const {t} = useText();
  return <>
    <ChoiceSelect label={t('workflow.ruleStatus')} value={rule.statusId} choices={statuses}
      placeholder={t('workflow.selectStatus')} fallback={t('workflow.savedReference')}
      change={statusId => change({...rule, statusId})} />
    <label><input type="checkbox" checked={rule.mostRecent ?? false}
      onChange={event => change({...rule, mostRecent: event.currentTarget.checked})} />
      {t('workflow.mostRecent')}
    </label>
  </>;
}

function ConditionControls({rule, change, fields, statuses, directory}: RuleContext & {
  rule: WorkflowCondition; change: (rule: WorkflowCondition) => void;
}) {
  const {t} = useText();
  switch (rule.kind) {
    case 'principal': return <PrincipalControls principal={rule.principal}
      change={principal => change({...rule, principal})} directory={directory.directory} />;
    case 'field-value': return <>
      <RuleFieldPicker items={fields} value={rule.field} change={field => change({...rule, field, value: null})} />
      <RuleValue key={rule.field} field={fields.find(field => field.id === rule.field)} value={rule.value}
        directory={directory} change={value => change({...rule, value})} />
      <label><input type="checkbox" checked={rule.negate ?? false}
        onChange={event => change({...rule, negate: event.currentTarget.checked})} />{t('workflow.negate')}</label>
    </>;
    case 'previous-status': return <PreviousStatus rule={rule} change={change} statuses={statuses} />;
    case 'subtasks-in-status': return <fieldset>
      <legend>{t('workflow.allowedStatuses')}</legend>
      {statuses.map(status => <label key={status.id}>
        <input type="checkbox" checked={rule.statusIds.includes(status.id)} onChange={event => change({...rule,
          statusIds: event.currentTarget.checked ? [...rule.statusIds, status.id]
            : rule.statusIds.filter(id => id !== status.id)})} />
        {status.name}
      </label>)}
    </fieldset>;
    case 'hidden': return <p className="muted">{t('workflow.hiddenHint')}</p>;
  }
}

export function ConditionRules({rules, change, mode, setMode, ...context}: RuleContext & {
  rules: WorkflowCondition[]; change: (rules: WorkflowCondition[]) => void;
  mode: 'all' | 'any'; setMode: (mode: 'all' | 'any') => void;
}) {
  const {t} = useText();
  return <RulePanel label={t('workflow.moreConditions')} count={rules.length}>
    {rules.length > 1 && <Field label={t('workflow.conditionMode')}>
      <select value={mode} onChange={event => setMode(event.currentTarget.value === 'any' ? 'any' : 'all')}>
        <option value="all">{t('workflow.allConditions')}</option>
        <option value="any">{t('workflow.anyCondition')}</option>
      </select>
    </Field>}
    {!rules.length && <p className="muted">{t('workflow.noConditions')}</p>}
    <RuleList entries={rules} change={change} kind={rule => rule.kind} title={t('workflow.conditionKind')} add={t('workflow.addCondition')}
      options={conditionKinds.map(id => ({id, name: t(`workflow.condition.${id}`)}))}
      make={kind => makeCondition(kind as Conditions, context)}
      render={(rule, set) => <ConditionControls {...context} rule={rule} change={set} />} />
  </RulePanel>;
}

type DateRule = Extract<WorkflowValidator, {kind: 'date-compare'}>;
function DateComparison({rule, fields, change}: {rule: DateRule; fields: RuleField[]; change: (rule: DateRule) => void}) {
  const {t} = useText();
  const dates = getDateFields(fields);
  const {target} = rule;
  return <>
    <RuleFieldPicker items={dates} value={rule.field} change={field => change({...rule, field})} />
    <div className="wf-pair">
      <Field label={t('workflow.dateOperator')}>
        <select value={rule.operator} onChange={event => change({...rule, operator: event.currentTarget.value as DateRule['operator']})}>
          {workflowDateOperators.map(operator => <option key={operator} value={operator}>{t(`workflow.date.${operator}`)}</option>)}
        </select>
      </Field>
      <Field label={t('workflow.compareWith')}>
        <select value={target.kind} onChange={event => {
          const kind = event.currentTarget.value as DateRule['target']['kind'];
          change({...rule, target: kind === 'field' ? {kind, field: dates.find(item => item.id !== rule.field)?.id ?? rule.field}
            : kind === 'date' ? {kind, value: ''} : {kind}});
        }}>
          {(['field', 'today', 'date'] as const).map(kind =>
            <option key={kind} value={kind}>{t(`workflow.dateTarget.${kind}`)}</option>)}
        </select>
      </Field>
    </div>
    {target.kind === 'field' && <RuleFieldPicker items={dates} value={target.field} label={t('workflow.targetField')}
      change={field => change({...rule, target: {...target, field}})} />}
    {target.kind === 'date' && <DateInput label={t('workflow.targetDate')} required value={target.value}
      onValueChange={value => change({...rule, target: {...target, value}})} />}
  </>;
}

function ValidatorControls({rule, change, fields, statuses}: RuleContext & {
  rule: WorkflowValidator; change: (rule: WorkflowValidator) => void;
}) {
  const {t} = useText();
  switch (rule.kind) {
    case 'regex': return <>
      <RuleFieldPicker items={fields.filter(field => field.kind === 'text' || field.kind === 'textarea')} value={rule.field} change={field => change({...rule, field})} />
      <Input label={t('workflow.pattern')} value={rule.pattern} maxLength={256} required spellCheck={false} autoComplete="off"
        onChange={event => change({...rule, pattern: event.currentTarget.value})} />
    </>;
    case 'date-compare': return <DateComparison rule={rule} change={change} fields={fields} />;
    case 'user-permission': return <>
      <RuleFieldPicker items={fields.filter(field => field.kind === 'user')} value={rule.field} change={field => change({...rule, field})} />
      <Field label={t('workflow.permission')}>
        <select value={rule.action} onChange={event => change({...rule, action: event.currentTarget.value as typeof rule.action})}>
          <PermissionOptions items={actions} />
        </select>
      </Field>
    </>;
    case 'field-changed': return <RuleFieldPicker items={fields} value={rule.field} change={field => change({...rule, field})} />;
    case 'previous-status': return <PreviousStatus rule={rule} change={change} statuses={statuses} />;
    case 'children-done': return <p className="muted">{t('workflow.childrenDoneHint')}</p>;
  }
}

export function ValidatorRules({rules, change, ...context}: RuleContext & {
  rules: WorkflowValidator[]; change: (rules: WorkflowValidator[]) => void;
}) {
  const {t} = useText();
  return <RulePanel label={t('workflow.moreValidators')} count={rules.length}>
    {!rules.length && <p className="muted">{t('workflow.noValidators')}</p>}
    <RuleList entries={rules} change={change} kind={rule => rule.kind} title={t('workflow.validatorKind')} add={t('workflow.addValidator')}
      options={validatorKinds.map(id => ({id, name: t(`workflow.validator.${id}`)}))}
      make={kind => makeValidator(kind as Validators, context)}
      render={(rule, set) => <ValidatorControls {...context} rule={rule} change={set} />} />
  </RulePanel>;
}

function PostFunctionControls({rule, change, fields, writable, directory}: {
  rule: WorkflowPostFunction; change: (rule: WorkflowPostFunction) => void;
  fields: RuleField[]; writable: RuleField[]; directory: RuleDirectory;
}) {
  const {t} = useText();
  const people = fields.filter(field => field.kind === 'user');
  switch (rule.kind) {
    case 'set-field': return <>
      <RuleFieldPicker items={writable} value={rule.field} change={field => change({...rule, field, value: null})} />
      <RuleValue key={rule.field} field={fields.find(field => field.id === rule.field)} value={rule.value} directory={directory}
        change={value => change({...rule, value})} />
    </>;
    case 'copy-field': return <>
      <RuleFieldPicker items={fields} label={t('workflow.sourceField')} value={rule.source} change={source => change({...rule, source})} />
      <RuleFieldPicker items={writable} label={t('workflow.targetField')} value={rule.field} change={field => change({...rule, field})} />
    </>;
    case 'clear-field': return <RuleFieldPicker items={writable.filter(field => field.id !== 'title' && field.id !== 'priorityId')}
      value={rule.field} change={field => change({...rule, field})} />;
    case 'assign': return <>
      <Field label={t('workflow.assigneeSource')}>
        <select value={rule.source} onChange={event => {
          const source = event.currentTarget.value as typeof rule.source;
          change({kind: rule.kind, source, ...(source === 'field' && {field: people[0]?.id ?? ''})});
        }}>
          {(['current', 'author', 'lead', 'field', 'clear'] as const).map(source =>
            <option value={source} key={source}>{t(`workflow.assigneeSource.${source}`)}</option>)}
        </select>
      </Field>
      {rule.source === 'field' && <RuleFieldPicker items={people} value={rule.field ?? ''}
        change={field => change({...rule, field})} />}
    </>;
    case 'security-level': return <LevelRulePicker directory={directory} value={rule.levelId}
      change={levelId => change({...rule, levelId})} />;
    case 'event': return <Input label={t('workflow.eventName')} value={rule.name} maxLength={64}
      hint="workflow.eventNameHint" spellCheck={false} autoComplete="off" required
      onChange={event => change({...rule, name: event.currentTarget.value})} />;
    case 'webhook': return <ReferencePicker path={directory.webhooks} label={t('workflow.webhook')}
      value={rule.subscriptionId} change={subscriptionId => change({...rule, subscriptionId})} webhooks />;
  }
}

export function PostFunctionRules({rules, change, fields, directory}: {
  rules: WorkflowPostFunction[]; change: (rules: WorkflowPostFunction[]) => void;
  fields: RuleField[]; directory: RuleDirectory;
}) {
  const {t} = useText();
  const writable = fields.filter(field => field.writable);
  return <RulePanel label={t('workflow.morePostFunctions')} count={rules.length}>
    <p className="muted">{t('workflow.postOrder')}</p>
    <RuleList entries={rules} change={change} kind={rule => rule.kind} title={t('workflow.postKind')} add={t('workflow.addPostFunction')} ordered
      options={postKinds.map(id => ({id, name: t(`workflow.post.${id}`)}))}
      make={kind => makePostFunction(kind as PostFunctions, writable)}
      render={(rule, set) => <PostFunctionControls rule={rule} change={set} fields={fields} writable={writable} directory={directory} />} />
  </RulePanel>;
}

type Restriction = NonNullable<WorkflowProperties['permissions']>[number];
export function PropertyRules({value, change, directory, status}: {
  value?: WorkflowProperties; change: (value: WorkflowProperties | undefined) => void;
  directory: RuleDirectory; status?: boolean;
}) {
  const {t} = useText();
  const actionLabel = useActionLabel();
  const permissions = value?.permissions ?? [];
  const available = status ? workflowPropertyActions : workflowTransitionPropertyActions;
  function set(permissions: Restriction[], editable = value?.editable) {
    change(editable === undefined && !permissions.length ? undefined
      : {...(editable !== undefined && {editable}), ...(permissions.length > 0 && {permissions})});
  }
  return <RulePanel label={t(status ? 'workflow.statusProperties' : 'workflow.transitionProperties')}
    count={permissions.length + (value?.editable === undefined ? 0 : 1)}>
    <Field label={t('workflow.editable')}>
      <select value={value?.editable === undefined ? '' : String(value.editable)} onChange={event => {
        const selected = event.currentTarget.value;
        const editable = selected === '' ? undefined : selected === 'true';
        change(editable === undefined && !permissions.length ? undefined
          : {...(editable !== undefined && {editable}), ...(permissions.length > 0 && {permissions})});
      }}>
        <option value="">{t('workflow.usePermissions')}</option>
        <option value="true">{t('workflow.enableEdit')}</option>
        <option value="false">{t('workflow.disableEdit')}</option>
      </select>
    </Field>
    <p className="muted">{t('workflow.restrictionsHint')}</p>
    <RuleList entries={permissions} change={set} kind={entry => entry.action} title={t('workflow.restrictedAction')} add={t('workflow.addRestriction')}
      options={available.map(id => ({id, name: actionLabel(id), disabled: permissions.some(entry => entry.action === id)}))}
      make={action => ({action: action as Restriction['action'], allow: []})}
      render={(entry, update) => <RestrictionPrincipals key={entry.action} entry={entry} update={update} directory={directory.directory} />} />
  </RulePanel>;
}

function RestrictionPrincipals({entry, update, directory}: {
  entry: Restriction; update: (rule: Restriction) => void; directory?: string;
}) {
  const {t, number} = useText();
  const addButton = useRef<HTMLButtonElement>(null);
  const [focused, setFocused] = useState<number>();
  return <>
    {!entry.allow.length && <p className="muted">{t('workflow.denyAll')}</p>}
    {entry.allow.map((principal, index) => <fieldset key={index} ref={element => {
      if (element && index === focused) {
        element.querySelector('select')?.focus();
        setFocused(undefined);
      }
    }}>
      <legend>{t('workflow.allowedPrincipal', {position: number(index + 1)})}</legend>
      <PrincipalControls principal={principal} directory={directory} change={next => update({...entry,
        allow: entry.allow.map((item, position) => position === index ? next : item)})} />
      <button type="button" className="text-btn wf-add-rule" onClick={() => {
        const allow = entry.allow.filter((_, position) => position !== index);
        if (allow.length) setFocused(Math.min(index, allow.length - 1));
        else addButton.current?.focus();
        update({...entry, allow});
      }}>
        {t('workflow.removePrincipal')}
      </button>
    </fieldset>)}
    <button ref={addButton} type="button" className="text-btn wf-add-rule" disabled={entry.allow.length >= 32}
      onClick={() => {
        setFocused(entry.allow.length);
        update({...entry, allow: [...entry.allow, emptyPrincipal()]});
      }}>
      {t('workflow.addPrincipal')}
    </button>
  </>;
}
