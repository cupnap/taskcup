import { cloneElement, useId, useState, type ReactElement } from 'react';
import {pluginText,
  checkDocument, documentToText, emptyDocument, isCustomTextField, plainTextDocument, type RichDocument,
  customFieldChoices, customFieldKindSchema, customFieldMultipleChoices, isVersionCustomField,
  type CustomFieldDefinition, type CustomFieldKind, type CustomFieldValue, type RosterMember, type User,
} from '@taskcup/shared';
import { useText } from '../../i18n';
import { Badge, Field, Notice } from '../../ui/components';
import { DocumentLimitNotice, isEmptyDocument, RichEditor, RichView } from '../../ui/editor';
import { DateInput } from '../../ui/DateInput';
import { usePages } from '../../ui/hooks';
import { personLabel } from '../../ui/identity';
import { IssueMarkdown, More } from '../issues/common';
import { VersionLinks, VersionPicker, useVersionOptions, type VersionChoice } from '../releases/VersionPicker';
import { KitDisplayNode } from '../plugin-host/UiKit';
import type { PluginFormRules } from '../plugin-host/FormRules';

export const projectFields = (id: string) => '/projects/' + encodeURIComponent(id) + '/custom-fields';
export const groupPicker = (projectId?: string) =>
  (projectId ? projectFields(projectId) : '/custom-fields') + '/picker/groups';

export function customValues(extensions?: Record<string,unknown>): Record<string, unknown> {
  const values = extensions?.customFields;
  return values && typeof values === 'object' && !Array.isArray(values) ? values as Record<string,unknown> : {};
}

const documentPrefix = 'customField.document.';
const kindPrefix = 'customField.kind.';
const inputPrefix = 'customField.';
export const usesChoices = (kind: CustomFieldKind) => customFieldChoices.some((choice) => choice === kind);
const usesGroups = (kind: CustomFieldKind) => kind === 'group' || kind === 'groups';
const allowsMultiple = (kind: CustomFieldKind) =>
  customFieldMultipleChoices.some((choice) => choice === kind) || kind === 'users' || kind === 'groups' || kind === 'versions';
export const editableValue = (kind: CustomFieldKind) => kind !== 'readonly' && kind !== 'hidden-switch';
export const editableField = (field:Pick<ControlField,'kind'|'pluginType'>) => editableValue(field.kind) && !field.pluginType?.valueExpression;

export function readFields(form: FormData) {
  const result: Record<string, CustomFieldValue> = {};
  for (const [key,rawKind] of form) {
    if (!key.startsWith(kindPrefix)) continue;
    const {data:kind} = customFieldKindSchema.safeParse(rawKind);
    if (!kind) continue;
    const id = key.slice(kindPrefix.length);
    const values = form.getAll(inputPrefix + id).map(String).filter(Boolean);
    const first = values[0] ?? '';
    if (form.has(documentPrefix + id)) {
      try {
        result[id] = JSON.parse(first) as RichDocument | null;
      } catch {
        result[id] = first;
      }
      continue;
    }
    let value: CustomFieldValue = first.trim() ? first : null;
    if (allowsMultiple(kind) || kind === 'cascade') value = values.length ? values : null;
    if (kind === 'labels') {
      const labels = first.split(',').map((label) => label.trim()).filter(Boolean);
      value = labels.length ? [...new Set(labels)] : null;
    }
    if (value !== null && kind === 'number') value = Number(first);
    if (value !== null && kind === 'datetime') {
      const parsed = new Date(first);
      if (Number.isFinite(parsed.getTime())) value = parsed.toISOString();
    }
    if (value !== null && kind === 'hidden-switch') value = first === 'true';
    result[id] = value;
  }
  return result;
}

export type Person = {id: string; name: string; active?: boolean};
export function usePeople(projectId: string | undefined, enabled: boolean) {
  const members = usePages<RosterMember>(enabled && projectId ? '/projects/' + projectId + '/members' : null);
  const global = usePages<User>(enabled && !projectId ? '/users' : null);
  return projectId
    ? {...members, items:members.items.map(({userId: id, name, active}) => ({id, name, active}))}
    : global;
}

export function PageControls({result,label}: {
  result: Pick<ReturnType<typeof usePages>, 'hasMore'|'busy'|'more'|'error'>; label?: string;
}) {
  return <>{result.hasMore && (label
    ? <button type="button" className="text-btn" disabled={result.busy} onClick={result.more}>{label}</button>
    : <More busy={result.busy} more={result.more}/>)}
    <Notice error={result.error}/>
  </>;
}
export const PeoplePages = PageControls;
export const usesPeople = (kind: CustomFieldKind) => kind === 'user' || kind === 'users';

export type References = {groups: readonly Person[]; projects: readonly Person[]};
export function withStoredGroupNames(references: References, extensions?: Record<string, unknown>): References {
  const groupNames = extensions?.customFieldGroups;
  if (!groupNames || typeof groupNames !== 'object' || Array.isArray(groupNames)) return references;
  const known = new Map(references.groups.map(group => [group.id, group]));
  for (const [id, name] of Object.entries(groupNames)) {
    if (typeof name === 'string') known.set(id, {id, name});
  }
  return {...references, groups: [...known.values()]};
}

export function useReferenceDirectories(projectId: string | undefined, kinds: readonly CustomFieldKind[], canBrowseGroups: boolean) {
  const groups = usePages<Person>(canBrowseGroups && kinds.some(usesGroups) ? groupPicker(projectId) : null);
  const projects = usePages<Person>(kinds.includes('project') ? '/projects' : null);
  return {groups, projects, references: {groups: groups.items, projects: projects.items}};
}
export function ReferencePages({result}: {result: ReturnType<typeof useReferenceDirectories>}) {
  const {t} = useText();
  return <><PageControls result={result.groups} label={t('customfields.moreGroups')}/>
    <PageControls result={result.projects} label={t('customfields.moreProjects')}/></>;
}

function localTime(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0,-1);
}

type ControlField = Pick<CustomFieldDefinition,'id'|'name'|'kind'|'required'|'options'>
  & Partial<Pick<CustomFieldDefinition,'description'|'helpText'|'renderer'|'pluginType'>>;

function ValueLabel({label, description, hint, children}: {
  label: string; description?: string; hint?: string;
  children: ReactElement<{id?: string; 'aria-describedby'?: string}>;
}) {
  const id = useId();
  const notes = [description, hint].filter(Boolean);
  return <div className="field cf-value-label">
    <label htmlFor={id}>{label}</label>
    {cloneElement(children,{id,'aria-describedby':notes.length ? id + '-help' : undefined})}
    {notes.length > 0 && <small id={id + '-help'}>{notes.join(' ')}</small>}
  </div>;
}

function optionText(item: Person & {disabled?: boolean}, t: ReturnType<typeof useText>['t']) {
  return item.disabled ? t('customfields.disabledOption', {name:item.name}) : personLabel(item,t);
}

const versionIds = (value: unknown) => (Array.isArray(value) ? value : [value])
  .filter((id): id is string => typeof id === 'string' && !!id);

function VersionInput({field, projectId, value, implicitDefault, autoFocus}: {
  field: ControlField; projectId: string; value: unknown; implicitDefault?: boolean; autoFocus?: boolean;
}) {
  const {t} = useText();
  const [selection, change] = useState<string[]>();
  const ids = versionIds(value);
  const initial = useVersionOptions(projectId, implicitDefault && selection === undefined ? ids : []);
  const initialIds = implicitDefault
    ? initial.data?.items.filter(option => !option.archived).map(option => option.id) ?? []
    : ids;
  const usingDefault = !!implicitDefault && selection === undefined;
  return (
    <>
      <input type="hidden" name={kindPrefix + field.id} value={field.kind} disabled={usingDefault} />
      <VersionPicker projectId={projectId} autoFocus={autoFocus} label={field.required ? t('customfields.requiredVersionLabel', {name:field.name}) : field.name}
        multiple={field.kind === 'versions'} value={selection ?? initialIds} onChange={change}
        name={usingDefault ? undefined : inputPrefix + field.id} />
    </>
  );
}

function visualDocument(value: unknown) {
  if (typeof value === 'string') return plainTextDocument(value);
  const checked = checkDocument(value);
  return checked.ok ? checked.document : emptyDocument();
}

function RichTextInput({field, value, autoFocus}: {field: ControlField; value: unknown; autoFocus?: boolean}) {
  const {t} = useText();
  const info = useId();
  const [document, setDocument] = useState(() => visualDocument(value));
  const singleLine = field.kind === 'text';
  const label = field.name + (field.required ? ' *' : '');
  return <fieldset className="cf-rich">
    <legend>{label}</legend>
    <input type="hidden" name={documentPrefix + field.id} value="1"/>
    <input type="hidden" name={inputPrefix + field.id} value={JSON.stringify(isEmptyDocument(document) ? null : document)}/>
    <RichEditor label={field.name} value={document} onChange={setDocument} autoFocus={autoFocus} required={field.required}
      describedBy={singleLine || field.description || field.helpText ? info : undefined} placeholder={t('customfields.editorPlaceholder')}/>
    {(singleLine || field.description || field.helpText) && <p className="muted cf-text-limit" id={info}>
      {[field.description,field.helpText,singleLine && t('customfields.singleLine')].filter(Boolean).join(' ')}
    </p>}
    <DocumentLimitNotice doc={document}/>
  </fieldset>;
}

type ValueInputProps = {
  field: ControlField; value: unknown; people?: readonly Person[]; references?: References;
  implicitUserDefault?: boolean; configuredDefault?: boolean;
  projectId?: string; implicitVersionDefault?: boolean; autoFocus?: boolean;
  appOptions?: NonNullable<NonNullable<NonNullable<ControlField['pluginType']>['edit']>['options']>;
  appLabel?: string;
};
export function ValueInput(props: ValueInputProps) {
  const {field, value, projectId, implicitVersionDefault, autoFocus} = props;
  const {t,locale} = useText();
  if (field.pluginType?.valueExpression) return configuredComputed(field, value, props.configuredDefault);
  if (field.pluginType?.edit || props.appOptions && field.pluginType) return <AppValueInput {...props}/>;
  const expression=pluginText(field.pluginType?.validation?.expression?.message, locale);
  const configured=expression?{...field,helpText:[field.helpText,expression].filter(Boolean).join(' ')}:field;
  if (isCustomTextField(field.kind) && field.renderer !== 'plain') return <>
    <input type="hidden" name={kindPrefix + field.id} value={field.kind}/>
    <RichTextInput field={configured} value={value} autoFocus={autoFocus}/>
  </>;
  if (isVersionCustomField(field.kind)) {
    if (!projectId) return <p className="muted">{t('customfields.versionDefaultProject')}</p>;
    return <VersionInput key={projectId + field.id} projectId={projectId} field={field} value={value}
      implicitDefault={implicitVersionDefault} autoFocus={autoFocus}/>;
  }
  return <OtherValueInput {...props} field={configured}/>;

  function configuredComputed(field:ControlField,value:unknown,configure?:boolean) {
    return configure
      ? <p className="muted">{t('customfields.computedByApp')}</p>
      : <div className="field"><strong>{field.name}</strong><ValueDisplay kind={field.kind} options={field.options}
        value={value} renderer={field.renderer} pluginType={field.pluginType}/></div>;
  }
}

export function ModifiedValueInput({rules,field,value,...rest}:ValueInputProps & {rules:PluginFormRules}) {
  const {id}=field;
  const name=rules.label(id,field.name);
  if (rules.visible(id,field.required) && !rules.writable(id,field.required) && field.renderer==='rich') {
    const current=rules.current(id,rules.value(id,value));
    return rules.decorate(id,<div className="field"><strong>{name}</strong>
      <input type="hidden" name={kindPrefix+id} value={field.kind}/>
      <input type="hidden" name={documentPrefix+id} value="1"/>
      <input type="hidden" name={inputPrefix+id} value={JSON.stringify(current??null)}/>
      <ValueDisplay kind={field.kind} options={field.options} renderer={field.renderer} pluginType={field.pluginType}
        value={current} projectId={rest.projectId}/></div>,field.required);
  }
  const candidate=rules.options(id);
  const options=candidate?.every(item=>field.kind==='number'?typeof item.value==='number'
    : isCustomTextField(field.kind) && field.renderer==='plain' && typeof item.value==='string')?candidate:undefined;
  return rules.decorate(id,<ValueInput {...rest}
    field={{...field,name,required:rules.required(id,field.required)}}
    value={rules.value(id,value)} appOptions={options} appLabel={rules.overrideLabel(id)}/>,field.required);
}

function AppValueInput({field,value,autoFocus,appOptions,appLabel,configuredDefault}:ValueInputProps) {
  const {locale,t}=useText();
  const editor=field.pluginType?.edit;
  const options=appOptions??editor?.options;
  const shown=typeof value==='number' || typeof value==='string'?String(value)
    : isCustomTextField(field.kind) && value ? documentToText(visualDocument(value)) : '';
  const name=inputPrefix+field.id;
  const label=configuredDefault?field.name:appLabel??pluginText(editor?.label, locale)??field.name;
  const description=[pluginText(editor?.description, locale),field.description,field.helpText,
    pluginText(field.pluginType?.validation?.expression?.message, locale)].filter(Boolean).join(' ');
  const bounds=field.pluginType?.validation;
  const props={name,required:field.required,autoFocus,defaultValue:shown};
  const hasOption=options?.some(option=>String(option.value)===shown);
  const placeholder=pluginText(editor?.placeholder, locale);
  return <>
    <input type="hidden" name={kindPrefix+field.id} value={field.kind}/>
    {field.kind==='date' || field.kind==='datetime'
      ? <DateInput label={label} kind={field.kind} hint={description||undefined}
        {...props} defaultValue={field.kind==='datetime'?localTime(shown):shown}/>
      : <Field label={label} hintText={description||undefined}>
        {options?<select {...props}><option value="">{t('customfields.choose')}</option>
          {!!shown && !hasOption && <option value={shown}>{shown}</option>}
          {options.map(option=><option key={String(option.value)} value={String(option.value)}>{pluginText(option.label, locale)}</option>)}
        </select> : field.kind==='textarea'
          ? <textarea {...props} rows={3} maxLength={Math.min(bounds?.maxLength??20000,20000)} placeholder={placeholder}/>
          : <input {...props} placeholder={placeholder} type={field.kind==='number' || field.kind==='url'?field.kind:'text'}
            min={bounds?.min} max={bounds?.max} step={field.kind==='number'?'any':undefined}
            maxLength={field.kind==='text'?Math.min(bounds?.maxLength??255,255):field.kind==='url'?Math.min(bounds?.maxLength??2048,2048):undefined}/>}
      </Field>}
  </>;
}

function OtherValueInput({
  field, value, people = [], references, implicitUserDefault = false, configuredDefault = false,
}: ValueInputProps) {
  const {t} = useText();
  const {kind} = field;
  const bounds = field.pluginType?.validation;
  const name = inputPrefix + field.id;
  const hintId = useId();
  const multiple = allowsMultiple(kind);
  const strings = Array.isArray(value) ? value.map(String)
    : typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? [String(value)] : [];
  const first = strings[0] ?? (value && isCustomTextField(kind) ? documentToText(visualDocument(value)) : '');
  const [selection,setSelection] = useState<string[]>();
  const selected = selection ?? strings;
  const configured = configuredDefault && usesChoices(kind)
    ? selected.filter((id) => field.options.some((option) => option.id === id && !option.disabled))
    : selected;
  const usingDefault = implicitUserDefault && selection === undefined;
  const required = field.required && !usingDefault;
  const label = field.name + (required ? ' *' : '');
  const help = field.helpText || (kind === 'labels' ? t('issues.labelsHint')
    : field.renderer === 'rich' ? t('issues.markdownHint')
    : multiple && kind !== 'checkboxes' ? t('customfields.multiHint') : undefined);
  const hidden = <input type="hidden" name={kindPrefix + field.id} value={kind} disabled={usingDefault}/>;

  if (kind === 'cascade') {
    const parent = configuredDefault && !field.options.some((option) => option.id === selected[0] && !option.parentId && !option.disabled)
      ? '' : selected[0] ?? '';
    const child = configuredDefault && !field.options.some((option) => option.id === selected[1] && option.parentId === parent && !option.disabled)
      ? '' : selected[1] ?? '';
    const options = (parentId?: string) => field.options.filter((option) => option.parentId === parentId)
      .map((option) => <option key={option.id} value={option.id}
        disabled={(option.disabled || !!parentId && field.options.some((root) => root.id === parentId && root.disabled)) &&
          option.id !== (parentId ? child : parent)}>{optionText(option,t)}</option>);
    return <div className="cf-cascade">
      {hidden}
      <ValueLabel label={label} description={field.description} hint={help}>
        <select name={name} required={required} value={parent} onChange={(event) => setSelection([event.currentTarget.value])}>
          <option value="">{t('customfields.choose')}</option>
          {options()}
        </select>
      </ValueLabel>
      {parent && field.options.some((option) => option.parentId === parent) && <ValueLabel label={t('customfields.childChoice')}>
        <select name={name} value={child} onChange={(event) => setSelection([parent,event.currentTarget.value])}>
          <option value="">{t('issues.none')}</option>
          {options(parent)}
        </select>
      </ValueLabel>}
    </div>;
  }
  if (kind === 'radio' || kind === 'checkboxes') {
    const checked = configured;
    const options = field.options.map((item) => ({
      ...item, blocked: !!item.disabled && !checked.includes(item.id),
    }));
    const firstEnabled = options.find((item) => !item.blocked)?.id;
    function toggle(id: string, selected: boolean) {
      if (kind === 'radio') setSelection(id ? [id] : []);
      else setSelection(checked.includes(id) === selected ? checked
        : selected ? [...checked,id] : checked.filter((item) => item !== id));
    }
    return <fieldset className="cf-context cf-choice-list" aria-describedby={field.description || help ? hintId : undefined}>
      <legend>{label}</legend>
      {hidden}
      {kind === 'radio' && !required && <label>
        <input type="radio" name={name} value="" checked={!checked.length} onChange={() => toggle('',true)}/>
        {t('issues.none')}
      </label>}
      {options.map((item) => <label key={item.id}>
        <input type={kind === 'radio' ? 'radio' : 'checkbox'} name={name} value={item.id}
          checked={checked.includes(item.id)} disabled={item.blocked}
          required={required && !checked.length && item.id === firstEnabled}
          onChange={(event) => toggle(item.id,event.currentTarget.checked)}/>
        {optionText(item,t)}
      </label>)}
      {(field.description || help) && <small id={hintId}>{[field.description,help].filter(Boolean).join(' ')}</small>}
    </fieldset>;
  }

  const directory = usesPeople(kind) ? people : usesGroups(kind) ? references?.groups : kind === 'project' ? references?.projects : undefined;
  const isReference = usesPeople(kind) || usesGroups(kind) || kind === 'project';
  const items: readonly (Person & {disabled?: boolean})[] = isReference ? directory ?? [] : field.options;
  const displayed = items.filter((item) => !implicitUserDefault || item.active !== false);
  const unavailable = implicitUserDefault || configuredDefault && usesChoices(kind) ? [] : strings.filter((id) => id && !items.some((item) => item.id === id));
  const picked = selection === undefined && implicitUserDefault ?
    strings.filter((id) => displayed.some((item) => item.id === id)) : configured;
  const isChoice = isReference || usesChoices(kind);
  const inputType = {number:'number',url:'url'} as const;
  const type = kind in inputType ? inputType[kind as keyof typeof inputType] : 'text';
  return <>
    {hidden}
    {kind === 'date' || kind === 'datetime' ? <DateInput label={label} kind={kind} name={name} required={required}
      hint={[field.description, help].filter(Boolean).join(' ') || undefined}
      defaultValue={kind === 'datetime' ? localTime(first) : first} />
      : <ValueLabel label={label} description={field.description} hint={help}>
      {kind === 'hidden-switch' ? <select name={name} defaultValue={first}>
        <option value="">{t('issues.none')}</option>
        <option value="true">{t('customfields.enabled')}</option>
        <option value="false">{t('customfields.disabled')}</option>
      </select> : isChoice ? <select name={name} required={required} multiple={multiple}
        value={multiple ? picked : picked[0] ?? ''}
        onChange={(event) => setSelection([...event.currentTarget.selectedOptions].map((item) => item.value))}>
        {!multiple && <option value="">{t('customfields.choose')}</option>}
        {displayed.map((item) => <option value={item.id} key={item.id}
          disabled={(item.active === false || !!item.disabled) && !picked.includes(item.id)}>{optionText(item,t)}</option>)}
        {unavailable.map((id) => <option key={id} value={id} disabled={!picked.includes(id)}>{t('customfields.unavailableValue')}</option>)}
      </select> : kind === 'textarea' || kind === 'readonly' ? <textarea rows={3} maxLength={bounds?.maxLength ?? 20000} required={required} name={name} defaultValue={first}/>
        : <input type={type} name={name} required={required}
          maxLength={kind === 'text' ? Math.min(bounds?.maxLength ?? 255,255) : kind === 'url' ? Math.min(bounds?.maxLength ?? 2048,2048) : undefined}
          min={bounds?.min} max={bounds?.max}
          step={type === 'number' ? 'any' : undefined}
          defaultValue={kind === 'labels' ? strings.join(', ') : first}/>}
    </ValueLabel>}
  </>;
}

export function ValueDisplay({kind,value,options,people = [],references,renderer,projectId,versions,compact,pluginType}: {
  kind: CustomFieldKind; value: unknown; options: ControlField['options']; people?: readonly Person[];
  references?: References; renderer?: ControlField['renderer']; compact?: boolean; pluginType?: ControlField['pluginType'];
  projectId?: string; versions?: readonly VersionChoice[];
}) {
  const {t,date,dateOnly,number} = useText();
  if (pluginType?.view) {
    let text=value;
    if (typeof value==='string' && kind==='date')
      text=dateOnly(value);
    if (typeof value==='string' && kind==='datetime') text=date(value);
    if (value && typeof value==='object') text=documentToText(visualDocument(value));
    const scalar=typeof text==='string' || typeof text==='number' || typeof text==='boolean'?text:undefined;
    return <div className="cf-plugin-view">{pluginType.view.map((node,index)=><KitDisplayNode key={node.kind+':'+index}
      node={node} value={'dataKey' in node && node.dataKey==='value'?scalar:undefined}/>)}</div>;
  }
  if (value == null || value === '' || (Array.isArray(value) && !value.length))
    return <span className="issue-muted">{t('issues.none')}</span>;
  function appValue(text:string) {
    if (pluginType?.display==='badge') return <span className="cf-app-badge"><Badge variant="neutral" text={text}/></span>;
    if (pluginType?.display==='code') return <code className="cf-text">{text}</code>;
    return <span className="cf-text">{text}</span>;
  }
  if (typeof value === 'number') return appValue(number(value));
  if (isVersionCustomField(kind) && projectId && !versions)
    return <VersionLinks projectId={projectId} ids={versionIds(value)} />;
  const label = (id: string) => {
    if (isVersionCustomField(kind)) return versions?.find(version => version.id === id)?.name ?? t('issues.none');
    const directory = usesPeople(kind) ? people : usesGroups(kind) ? references?.groups : kind === 'project' ? references?.projects : undefined;
    if (usesChoices(kind)) return options.find((option) => option.id === id)?.name ?? t('customfields.unavailableValue');
    if (directory || usesGroups(kind) || kind === 'project')
      return directory?.find((item) => item.id === id)?.name ?? t('customfields.unavailableValue');
    return id;
  };
  if (Array.isArray(value)) {
    const items = value.map(String);
    if (kind === 'cascade') return <span className="cf-text">{items.map(label).join(' › ')}</span>;
    return <span className="issue-tags">{items.map((item) => <span key={item}>{label(item)}</span>)}</span>;
  }
  if (isCustomTextField(kind)) {
    if (pluginType?.display==='badge' || pluginType?.display==='code')
      return appValue(typeof value==='string' ? value : documentToText(visualDocument(value)));
    if (renderer !== 'plain' && !compact) return <RichView document={visualDocument(value)}/>;
    if (typeof value === 'object') return <span className="cf-text">{documentToText(visualDocument(value))}</span>;
  }
  if (typeof value !== 'string') return <span className="issue-muted">{t('issues.none')}</span>;
  if (kind === 'url' && /^https?:\/\//i.test(value))
    return <a href={value} target="_blank" rel="noreferrer">{pluginType ? appValue(value) : value}</a>;
  if (kind === 'datetime') return <time dateTime={value}>{appValue(date(value))}</time>;
  if (kind === 'date') return <time dateTime={value}>{appValue(dateOnly(value))}</time>;
  if (renderer === 'rich') return <IssueMarkdown text={value}/>;
  return appValue(label(value));
}
