import {useRef, useState, type ReactNode} from 'react';
import {
  customFieldMultipleChoices, type CustomFieldDefinition,
  type IssueOptions, type IssueSecurityScheme, type WorkflowPrincipal, type WorkflowProperties,
  type WebhookSubscription,
} from '@taskcup/shared';
import {useText} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {Field, Input} from '../../ui/components';
import {usePages} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {newId} from '../../ui/id';
import {PickEntry, paths, useActionLabel} from '../permissions/controls';
import {ChoiceSelect, MoreChoices, OrderButtons, reorder, type Choice} from '../screens/controls';
import {screenFieldLabels} from '../screens/issue-ui';
import {epicColors, epicStatusLabels} from '../issue-extras/values';
import {VersionPicker} from '../releases/VersionPicker';

export type RuleDirectory = {
  projectId?: string;
  directory?: string;
  levels?: string;
  securitySchemes?: string;
  priorities?: string;
  webhooks?: string;
  components?: string;
};

type Kind = CustomFieldDefinition['kind'] | 'components';
export type RuleField = Choice & {
  kind: Kind;
  options?: CustomFieldDefinition['options'] | Choice[];
  writable?: boolean;
};
type Value = string | string[] | boolean | number | null;

const principalKinds = ['role', 'group', 'user', 'author', 'assignee', 'lead'] as const;
const builtinRoles = ['admin', 'member', 'viewer'] as const;
const roleKeys = {
  admin: 'permissions.defaultAdmin',
  member: 'permissions.defaultMember',
  viewer: 'permissions.defaultViewer',
} as const;

export function PrincipalControls({principal, change, directory}: {
  principal: WorkflowPrincipal;
  change: (principal: WorkflowPrincipal) => void;
  directory?: string;
}) {
  const {t} = useText();
  const [selection, setSelection] = useState<Choice>();
  const {kind} = principal;
  const id = 'id' in principal ? principal.id : '';
  const identityLabel = t(kind === 'lead' ? 'workflow.projectLead' : `permissions.${kind}`);
  return <>
    <Field label={t('workflow.principalKind')}>
      <select value={kind} onChange={event => {
        const next = event.currentTarget.value as WorkflowPrincipal['kind'];
        setSelection(undefined);
        change(next === 'role' ? {kind: next, id: 'admin'}
          : next === 'group' || next === 'user' ? {kind: next, id: ''} : {kind: next});
      }}>
        {principalKinds.map(next => <option key={next} value={next}>
          {t(next === 'lead' ? 'workflow.projectLead' : `permissions.${next}`)}
        </option>)}
      </select>
    </Field>
    {'id' in principal && (directory ? <PickEntry
      key={principal.kind}
      path={directory + '/' + paths[principal.kind]}
      label={identityLabel}
      value={id}
      initial={id ? (selection?.id === id ? selection : undefined) ?? {
        id, name: Object.hasOwn(roleKeys, id) ? t(roleKeys[id as keyof typeof roleKeys]) : t('workflow.savedReference'),
      } : undefined}
      onChange={item => {
        setSelection(item);
        change({...principal, id: item.id});
      }}
    /> : principal.kind === 'role' ? <>
      <Field label={identityLabel}>
        <select value={(builtinRoles as readonly string[]).includes(id) ? id : ''} onChange={event => change({...principal, id: event.currentTarget.value})}>
          {builtinRoles.map(role => <option key={role} value={role}>{t(roleKeys[role])}</option>)}
          <option value="">{t('workflow.customRole')}</option>
        </select>
      </Field>
      {!(builtinRoles as readonly string[]).includes(id) && <ReferenceInput value={id} label={identityLabel} change={value => change({...principal, id: value})} />}
    </> : <ReferenceInput value={id} label={identityLabel} change={value => change({...principal, id: value})} />)}
  </>;
}

function ReferenceInput({value, label, change}: {value: string; label: string; change: (value: string) => void}) {
  const {t} = useText();
  return <Input label={t('workflow.referenceId', {name: label})} value={value} autoComplete="off"
    maxLength={36} onChange={event => change(event.currentTarget.value)} />;
}

export function ReferencePicker({path, label, value, change, clearable, webhooks}: {
  path?: string;
  label: string;
  value: string;
  change: (value: string) => void;
  clearable?: boolean;
  webhooks?: boolean;
}) {
  const {t} = useText();
  const list = usePages<Choice & Partial<WebhookSubscription>>(path ?? null);
  const choices = webhooks ? list.items.filter(item => !item.pluginKey && !item.oauthManaged) : list.items;
  if (!path) return <ReferenceInput label={label} value={value} change={change} />;
  return <>
    <ChoiceSelect label={label} value={value} placeholder={t(clearable ? 'workflow.clearLevel' : 'workflow.selectReference')}
      choices={choices} fallback={t('workflow.savedReference')} change={change} />
    <MoreChoices choices={list} />
    {list.loaded && !choices.length && webhooks && <p className="muted">{t('workflow.noWebhooks')}</p>}
  </>;
}

export function LevelRulePicker({directory, value, change}: {
  directory: RuleDirectory; value: string | null; change: (value: string | null) => void;
}) {
  const {t} = useText();
  const label = t('workflow.level');
  const shared = usePages<IssueSecurityScheme>(directory.securitySchemes ?? null);
  if (directory.projectId || !directory.securitySchemes) return <ReferencePicker path={directory.levels}
    label={label} value={value ?? ''} change={next => change(next || null)} clearable />;
  const schemes = shared.items.filter(item => item.levels.length);
  const selected = schemes.find(scheme => scheme.levels.some(level => level.id === value));
  return <>
    <Field label={label}>
      <select value={value ?? ''} onChange={event => change(event.currentTarget.value || null)}>
        <option value="">{t('workflow.clearLevel')}</option>
        {value && !selected && <option value={value}>{t('workflow.savedReference')}</option>}
        {schemes.map(scheme => <optgroup key={scheme.id} label={scheme.name}>
          {scheme.levels.map(level => <option key={level.id} value={level.id}>{level.name}</option>)}
        </optgroup>)}
      </select>
    </Field>
    <MoreChoices choices={shared} />
  </>;
}

export function RulePanel({label, count, children}: {label: string; count: number; children: ReactNode}) {
  const {number} = useText();
  return <details className="wf-rule-panel">
    <summary>
      <span>{label}</span>
      {count > 0 && <span className="wf-rule-count" aria-hidden="true">{number(count)}</span>}
    </summary>
    <div className="wf-rule-content">{children}</div>
  </details>;
}

export function RuleList<Entry>({entries, change, options, kind, make, render, title, add, ordered, max = 32}: {
  entries: readonly Entry[];
  change: (entries: Entry[]) => void;
  options: readonly (Choice & {disabled?: boolean})[];
  kind: (entry: Entry) => string;
  make: (kind: string) => Entry;
  render: (entry: Entry, set: (entry: Entry) => void) => ReactNode;
  title: string;
  add: string;
  ordered?: boolean;
  max?: number;
}) {
  const {t, number} = useText();
  const [keys, setKeys] = useState(() => entries.map(newId));
  const [focused, setFocused] = useState<string>();
  const addButton = useRef<HTMLButtonElement>(null);
  const available = options.find(option => !option.disabled);
  function move(from: number, to: number) {
    setKeys(reorder(keys, from, to));
    setFocused(keys[from]);
    change(reorder(entries, from, to));
  }
  function update(index: number, entry: Entry) {
    change(entries.map((item, position) => position === index ? entry : item));
  }
  function remove(index: number) {
    const nextKeys = keys.filter((_, position) => position !== index);
    setKeys(nextKeys);
    setFocused(nextKeys[Math.min(index, nextKeys.length - 1)]);
    if (!nextKeys.length) addButton.current?.focus();
    change(entries.filter((_, position) => position !== index));
  }
  return <>
    {entries.length > 0 && <ol className="wf-rule-list">
      {entries.map((entry, index) => {
        const name = options.find(option => option.id === kind(entry))?.name ?? title;
        const description = t('workflow.rulePosition', {name, position: number(index + 1)});
        return <li key={keys[index]} className="wf-rule-item" aria-label={description}>
          <div className="wf-rule-header">
            <Field label={title}>
              <select value={kind(entry)} ref={element => {
                if (element && focused === keys[index]) {
                  element.focus();
                  setFocused(undefined);
                }
              }} onChange={event => update(index, make(event.currentTarget.value))}>
                {options.map(option => <option key={option.id} value={option.id}
                  disabled={option.disabled && option.id !== kind(entry)}>{option.name}</option>)}
              </select>
            </Field>
            <div className="wf-rule-buttons">
              {ordered && <OrderButtons name={description}
                before={index > 0 ? () => move(index, index - 1) : undefined}
                after={index + 1 < entries.length ? () => move(index, index + 1) : undefined} />}
              <button type="button" className="icon-btn" aria-label={t('workflow.removeRule', {name: description})}
                onClick={() => remove(index)}><Icon name="close" /></button>
            </div>
          </div>
          {render(entry, changed => update(index, changed))}
        </li>;
      })}
    </ol>}
    <button ref={addButton} type="button" className="btn wf-add-rule" disabled={entries.length >= max || !available}
      onClick={() => {
        if (!available) return;
        const key = newId();
        setKeys([...keys, key]);
        setFocused(key);
        change([...entries, make(available.id)]);
      }}>{add}</button>
  </>;
}

type Restriction = NonNullable<WorkflowProperties['permissions']>[number];
export function PermissionOptions({items}: {items: readonly Restriction['action'][]}) {
  const label = useActionLabel();
  return items.map(action => <option key={action} value={action}>{label(action)}</option>);
}

export function RuleFieldPicker({items, value, change, label}: {
  items: readonly RuleField[];
  value: string;
  change: (field: string) => void;
  label?: string;
}) {
  const {t} = useText();
  return <ChoiceSelect label={label ?? t('workflow.ruleField')} value={value} change={change} placeholder={t('workflow.selectField')}
    choices={items} fallback={t('workflow.unavailableField')} />;
}

export function RuleValue({field, value, change, directory}: {
  field?: RuleField;
  value: Value;
  change: (value: Value) => void;
  directory: RuleDirectory;
}) {
  const {t} = useText();
  const kind = field?.kind ?? 'text';
  const label = t('workflow.ruleValue');
  const string = typeof value === 'string' ? value : '';
  const list = Array.isArray(value) ? value : [];
  if (kind === 'date' || kind === 'datetime') return <DateInput kind={kind} label={label} value={kind === 'datetime' ? string.replace(/Z$/, '') : string}
    onValueChange={next => change(next ? kind === 'datetime' ? next + 'Z' : next : null)} />;
  if (kind === 'hidden-switch') return <Field label={label}>
    <select value={value === null ? '' : String(value)} onChange={event => change(event.currentTarget.value === ''
      ? null : event.currentTarget.value === 'true')}>
      <option value="">{t('workflow.emptyValue')}</option>
      <option value="true">{t('workflow.enabledValue')}</option>
      <option value="false">{t('workflow.disabledValue')}</option>
    </select>
  </Field>;
  const versions = field?.id === 'fixVersions' || field?.id === 'affectedVersions';
  if (kind === 'components' && directory.components) return <ComponentChoices
    path={directory.components} value={list} change={change} />;
  if (kind === 'components') return <ListValue value={list} change={change} />;
  if ((kind === 'version' || kind === 'versions') && directory.projectId) return <VersionPicker projectId={directory.projectId} label={label}
    multiple={kind === 'versions'} value={kind === 'version' ? string ? [string] : [] : list}
    onChange={ids => change(kind === 'version' ? ids[0] ?? null : versions || ids.length ? ids : null)} />;
  if ((kind === 'user' || kind === 'group') && directory.directory) return <PickEntry
    path={directory.directory + '/' + paths[kind]} value={string} label={label}
    initial={string ? {id:string,name:t('workflow.savedReference')} : undefined}
    onChange={item => change(item.id || null)} />;
  if (field?.id === 'priorityId' && !field.options?.length) return <ReferencePicker
    path={directory.priorities} label={label} value={string} change={next => change(next || null)} />;
  if (field?.options) {
    const options = field.options.filter(option => !('disabled' in option && option.disabled));
    if (kind === 'cascade') return <CascadeValue options={field.options} value={list} change={change} />;
    if (customFieldMultipleChoices.some(item => item === kind)) return <MultiChoiceValue label={label}
      items={options} value={list} change={next => change(next.length ? next : null)} />;
    return <ChoiceSelect label={label} value={string} change={next => change(next || null)}
      placeholder={t('workflow.emptyValue')} choices={options} fallback={t('workflow.savedReference')} />;
  }
  if (kind === 'number') return <Input label={label} type="number" step="any"
    value={typeof value === 'number' ? value : ''} onChange={event => {
      const next = event.currentTarget.valueAsNumber;
      change(Number.isFinite(next) ? next : null);
    }} />;
  if (kind === 'textarea') return <Field label={label}><textarea value={string}
    maxLength={20000} rows={3} onChange={event => {
      const text = event.currentTarget.value;
      change(field?.id === 'environment' || field?.id === 'description' ? text : text || null);
    }} /></Field>;
  if (['labels', 'groups', 'users', 'versions'].includes(kind)) return <ListValue value={list}
    change={items => change(kind === 'labels' || versions || items.length ? items : null)} />;
  return <Input label={label} value={string} type={kind === 'url' ? 'url' : 'text'}
    onChange={event => change(event.currentTarget.value || null)} />;
}

function MultiChoiceValue({label, items, value, change}: {
  label: string; items: readonly Choice[]; value: string[]; change: (value: string[]) => void;
}) {
  return <fieldset>
    <legend>{label}</legend>
    {items.map(item => <label key={item.id}>
      <input type="checkbox" checked={value.includes(item.id)} onChange={event => change(event.currentTarget.checked
        ? [...value, item.id] : value.filter(id => id !== item.id))} />
      {item.name}
    </label>)}
  </fieldset>;
}

function ComponentChoices({path, value, change}: {path: string; value: string[]; change: (value: string[]) => void}) {
  const {t} = useText();
  const pages = usePages<Choice>(path);
  const known = new Set(pages.items.map(({id}) => id));
  const retained = value.filter(id => !known.has(id)).map(id => ({id, name: t('workflow.savedReference')}));
  return <>
    <MultiChoiceValue label={t('workflow.ruleValue')} items={[...pages.items, ...retained]} value={value} change={change} />
    {pages.loaded && !pages.items.length && <p className="muted">{t('components.pickerEmpty')}</p>}
    <MoreChoices choices={pages} />
  </>;
}

function ListValue({value, change}: {value: string[]; change: (value: string[]) => void}) {
  const {t} = useText();
  const [text, setText] = useState(() => value.join(', '));
  return <Input label={t('workflow.ruleValue')} value={text} hint="workflow.listValueHint"
    onChange={event => {
      const next = event.currentTarget.value;
      setText(next);
      const items = [...new Set(next.split(',').map(item => item.trim()).filter(Boolean))];
      change(items);
    }} />;
}

function CascadeValue({options, value, change}: {
  options: NonNullable<RuleField['options']>;
  value: string[];
  change: (value: Value) => void;
}) {
  const {t} = useText();
  const [root = '', child = ''] = value;
  return <>
    <ChoiceSelect label={t('workflow.ruleValue')} value={root} change={next => change(next ? [next] : null)}
      placeholder={t('workflow.emptyValue')} fallback={t('workflow.savedReference')}
      choices={options.filter(option => !('parentId' in option && option.parentId))} />
    {root && <ChoiceSelect label={t('workflow.childValue')} value={child} change={next => change(next ? [root, next] : [root])}
      placeholder={t('workflow.emptyValue')} fallback={t('workflow.savedReference')}
      choices={options.filter(option => 'parentId' in option && option.parentId === root)} />}
  </>;
}

export function ruleFields(definitions: readonly CustomFieldDefinition[], fields: ReadonlyMap<string, string>,
  options: Pick<IssueOptions, 'priorities'> & {resolutions: readonly Choice[]}, t: ReturnType<typeof useText>['t']): RuleField[] {
  const special: Partial<Record<string, Pick<RuleField, 'kind' | 'options'>>> = {
    description: {kind: 'textarea'},
    priorityId: {kind: 'select', options: options.priorities},
    resolutionId: {kind: 'select', options: [...options.resolutions]},
    assigneeId: {kind: 'user'},
    dueDate: {kind: 'date'},
    labels: {kind: 'labels'},
  };
  const extensions = {
    startDate: {kind: 'date'},
    environment: {kind: 'textarea'},
    storyPoints: {kind: 'number'},
    components: {kind: 'components'},
    fixVersions: {kind: 'versions'},
    affectedVersions: {kind: 'versions'},
    epicName: {kind: 'text'},
    epicColor: {kind: 'select', options: Object.entries(epicColors).map(([id, name]) => ({id, name: t(name)}))},
    epicStatus: {kind: 'select', options: Object.entries(epicStatusLabels).map(([id, name]) => ({id, name: t(name)}))},
  } satisfies Partial<Record<keyof typeof screenFieldLabels, Pick<RuleField, 'kind' | 'options'>>>;
  const custom = new Map(definitions.map(field => [field.id, field]));
  return [
    ...[...fields].map(([id, name]): RuleField => {
      const definition = custom.get(id);
      if (definition) return {id, name, kind: definition.kind,
        options: ['select', 'multiselect', 'cascade', 'radio', 'checkboxes'].includes(definition.kind) ? definition.options : undefined,
        writable: definition.kind !== 'readonly' && definition.kind !== 'hidden-switch'};
      return {id, name, kind: 'text', writable: true, ...special[id]};
    }),
    ...(Object.keys(extensions) as (keyof typeof extensions)[]).map(id => ({
      id, name: t(screenFieldLabels[id]), writable: true, ...extensions[id],
    })),
    {id: 'authorId', name: t('issues.field.author'), kind: 'user'},
    {id: 'createdAt', name: t('issues.field.createdAt'), kind: 'datetime'},
    {id: 'updatedAt', name: t('issues.field.updatedAt'), kind: 'datetime'},
    {id: 'resolvedAt', name: t('issues.field.resolvedAt'), kind: 'datetime'},
  ];
}
