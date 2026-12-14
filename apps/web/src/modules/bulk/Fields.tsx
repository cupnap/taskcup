import {useEffect, useState, type ReactNode} from 'react';
import type {CustomFieldDefinition, IssueOptions, IssuePatch, IssueSearchResult, Project} from '@taskcup/shared';
import {useText} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource} from '../../ui/hooks';
import {personLabel} from '../../ui/identity';
import {editableValue, PageControls, projectFields, readFields, ReferencePages, usePeople, useReferenceDirectories,
  usesPeople, ValueInput} from '../customfields/values';
import {issueFormText, projectPath, useIssueOptions} from '../issues/api';
import {IssuePicker, More} from '../issues/common';
import {issueCreateFields} from '../issues/extensions';
import {LabelPicker, readLabels} from '../issues/LabelPicker';
import {screenFieldLabels} from '../screens/issue-ui';
import {resolutionLabel} from '../workflow/resolution-label';
import {CollectionControl, isCollectionField} from './Collections';

const baseFields = ['title','description','assigneeId','priorityId','labels','dueDate','parentId'] as const;
const extensionLabels = {...screenFieldLabels,team:'teams.field',originalEstimate:'worklog.originalEstimate'} as const;
const projectExtensions = issueCreateFields.filter(field => field.id !== 'customFields' && field.id in extensionLabels);
const emptyValues: Record<string, unknown> = {
  components:[],fixVersions:[],affectedVersions:[],startDate:null,environment:null,epicName:null,team:null,storyPoints:null,
};
export type BulkFieldValues = Omit<IssuePatch,'statusId'|'descriptionVersion'>;

export function readBulkFields(form: FormData): BulkFieldValues {
  const result: BulkFieldValues = {};
  for (const key of ['title','description','priorityId','assigneeId','dueDate','parentId','resolutionId','labels'] as const) {
    if (!form.has(key)) continue;
    const value = issueFormText(form,key);
    switch (key) {
      case 'title': case 'description': case 'priorityId':
        result[key] = value;
        break;
      case 'assigneeId': case 'dueDate': case 'parentId': case 'resolutionId':
        result[key] = value || null;
        break;
      case 'labels':
        result.labels = readLabels(form,key);
    }
  }
  const extensions: Record<string,unknown> = {};
  for (const {id,read} of projectExtensions) {
    if (!form.has('bulk.field.' + id)) continue;
    const value = read(form) ?? emptyValues[id];
    if (value !== undefined) extensions[id] = value;
  }
  const customFields = readFields(form);
  if (Object.keys(customFields).length) extensions.customFields = customFields;
  if (Object.keys(extensions).length) result.extensions = extensions;
  return result;
}

function ToggleField({label, children}: {label:string;children:ReactNode}) {
  const [active, setActive] = useState(false);
  return <div className="bulk-field">
    <label className="bulk-toggle"><input type="checkbox" checked={active} onChange={event => setActive(event.target.checked)} />
      <span>{label}</span>
    </label>
    {active && <div className="bulk-field-control">{children}</div>}
  </div>;
}

function ParentControl({projectId}: {projectId:string}) {
  const {t} = useText();
  const [parent,setParent] = useState<IssueSearchResult | null>(null);
  return <>
    <IssuePicker label={t('issues.field.parent')} value={parent} onChange={setParent} projectId={projectId}/>
    <input type="hidden" name="parentId" value={parent?.id ?? ''} />
  </>;
}

export function BulkFields({projectId,typeId,only,required=[],transition=false,extensionsOnly=false,collectionIssueKey}: {
  projectId:string;typeId:string;only?:readonly string[];required?:readonly string[];transition?:boolean;extensionsOnly?:boolean;
  collectionIssueKey?:string;
}) {
  const {t} = useText();
  const project = useResource<Project>(projectPath(projectId));
  const options = useIssueOptions(projectId);
  const applicable = (id: string) => !only || only.includes(id);
  const projectInfo = project.data;
  const optionData = options.data;
  const known = new Set<string>([...baseFields,'resolutionId',...projectExtensions.map(({id}) => id)]);
  const wantsCustom = !only || only.some(id => !known.has(id));
  const catalog = usePages<CustomFieldDefinition>(wantsCustom ? projectFields(projectId) + '?' + new URLSearchParams({typeId}) : null);
  const custom = catalog.items.filter(field => applicable(field.id) && editableValue(field.kind));
  const people = usePeople(projectId,applicable('assigneeId') || custom.some(field => usesPeople(field.kind)));
  const directories = useReferenceDirectories(projectId,custom.map(field => field.kind),projectInfo?.actions.includes('permissions.manage') ?? false);
  const available = new Set(catalog.items.map(({id}) => id));
  const missing = only?.some(id => !known.has(id) && !available.has(id)) ?? false;
  const {hasMore,busy,more}=catalog;
  useEffect(() => {
    if (missing && hasMore && !busy) more();
  },[missing,hasMore,busy,more]);

  if (project.error || options.error) return <div data-bulk-fields-pending><Notice error={project.error ?? options.error} /></div>;
  if (!projectInfo || !optionData) return <div data-bulk-fields-pending><Loading /></div>;
  const core = extensionsOnly ? [] : [...baseFields,...(transition ? ['resolutionId' as const] : [])].filter(applicable);
  const wrap = (id: string,label:string,render:(mandatory:boolean) => ReactNode) =>
    required.includes(id) ? <div key={id} className="bulk-field" data-bulk-required={id}>{render(true)}</div>
      : <ToggleField key={id} label={label}>{render(false)}</ToggleField>;
  return <div className="bulk-fields" data-bulk-fields-pending={missing || undefined}>
    {core.map(id => {
      const label = t(screenFieldLabels[id]);
      if (!transition && id === 'assigneeId' && !projectInfo.actions.includes('issue.assign')) return null;
      if (id === 'labels' && collectionIssueKey) return wrap(id,label,() =>
        <CollectionControl field={id} projectId={projectId} issueKey={collectionIssueKey}/>);
      return wrap(id,label,mandatory => <CoreControl id={id} label={label} required={mandatory}
        projectId={projectId} options={optionData} people={people.items}/>);
    })}
    {projectExtensions.filter(({id}) => applicable(id)).map(({id,Field: Control}) => {
      if (id.startsWith('epic') && !optionData.types.find(type => type.id === typeId)?.epic) return null;
      if (id === 'components' && !projectInfo.actions.includes('components.view')) return null;
      const label = t(extensionLabels[id as keyof typeof extensionLabels]);
      if (collectionIssueKey && isCollectionField(id)) return wrap(id,label,() =>
        <CollectionControl field={id} projectId={projectId} issueKey={collectionIssueKey}/>);
      return wrap(id,label,() => <>
        <input type="hidden" name={'bulk.field.' + id} value="1" />
        <Control project={projectInfo} options={optionData} typeId={typeId} />
      </>);
    })}
    {collectionIssueKey && projectInfo.actions.includes('issue-extras.watchers.manage') && wrap(
      'watchers',t('issues.watchers'),() => <CollectionControl field="watchers" projectId={projectId} issueKey={collectionIssueKey}/>,
    )}
    {custom.map(field => wrap(field.id,field.name,mandatory => <ValueInput field={{...field,required:mandatory || field.required}}
      projectId={projectId} value={undefined} people={people.items} references={directories.references} />))}
    <PageControls result={people} /><ReferencePages result={directories} />
    {catalog.hasMore && <More busy={catalog.busy} more={catalog.more} />}
    <Notice error={catalog.error ?? (missing && catalog.loaded && !catalog.hasMore ? 'WORKFLOW_FIELD_CONTEXT' : undefined)} />
  </div>;
}

function CoreControl({id,label,required,options,people,projectId}: {
  id: typeof baseFields[number] | 'resolutionId'; label:string;required:boolean;options:IssueOptions;
  people:ReturnType<typeof usePeople>['items']; projectId:string;
}) {
  const {t} = useText();
  if (id === 'dueDate') return <DateInput name={id} label={label} required={required}/>;
  if (id === 'parentId') return <ParentControl projectId={projectId} />;
  if (id === 'title') return <Input name={id} label={label} maxLength={255} required />;
  if (id === 'labels') return <LabelPicker name={id} label={label} required={required} />;
  if (id === 'description') return <Field label={label}><textarea name={id} rows={3} maxLength={20000} required={required}/></Field>;
  return <Field label={label}><select name={id} defaultValue="" required={required || id === 'priorityId'}>
    <option value="">{t(id === 'assigneeId' ? 'issues.unassigned' : id === 'resolutionId' ? 'issues.none' : 'bulk.selectFieldValue')}</option>
    {id === 'assigneeId' ? people.filter(person => person.active !== false).map(person =>
      <option key={person.id} value={person.id}>{personLabel(person,t)}</option>) :
      id === 'resolutionId' ? options.resolutions?.map(choice =>
        <option key={choice.id} value={choice.id}>{resolutionLabel(choice,t)}</option>) :
        options.priorities.map(priority => <option key={priority.id} value={priority.id}>{priority.name}</option>)}
  </select></Field>;
}
