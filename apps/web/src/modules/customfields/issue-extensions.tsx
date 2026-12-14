import { Fragment, useEffect, useState } from 'react';
import { isVersionCustomField, type CustomFieldDefinition, type IssueSummary, type Project, type RosterMember, type Screen } from '@taskcup/shared';
import { page } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Loading, Notice } from '../../ui/components';
import { codeOf, usePages } from '../../ui/hooks';
import { More } from '../issues/common';
import { fieldOnScreen } from '../screens/issue-ui';
import type { IssueWebExtensions } from '../issues/extensions';
import type { PluginFormRules } from '../plugin-host/FormRules';
import { projectVersionsPath, type VersionChoice } from '../releases/VersionPicker';
import { customValues, editableField, ModifiedValueInput, PageControls, projectFields, readFields, ReferencePages, usePeople, useReferenceDirectories, usesPeople, ValueDisplay, ValueInput, withStoredGroupNames, type Person, type References } from './values';

export function useCustomCreateFields(project: Project, typeId: string, screen: Screen | null | undefined, rules?:PluginFormRules) {
  const fields = usePages<CustomFieldDefinition>(typeId && screen !== undefined ? projectFields(project.id) + '?typeId=' + typeId : null);
  const editable = fields.items.filter(field => editableField(field) && fieldOnScreen(screen ?? null, field.id));
  const kinds = editable.map(field => field.kind);
  const users = usePeople(project.id,kinds.some(usesPeople));
  const dirs = useReferenceDirectories(project.id,kinds,project.actions.includes('permissions.manage'));
  const controls = Object.fromEntries(editable.map(field => {
    const props={
      field:screen?.required.includes(field.id) ? {...field,required:true} : field,
      value:field.defaultValue,people:users.items,references:dirs.references,projectId:project.id,
      implicitVersionDefault:isVersionCustomField(field.kind) && field.defaultValue!=null,
      implicitUserDefault:['user','users','project','group','groups'].includes(field.kind) && field.defaultValue!=null,
    };
    return [field.id,rules?<ModifiedValueInput {...props} rules={rules}/>:<ValueInput {...props}/>];
  }));
  const support = <>
    {screen !== undefined && !fields.loaded && !fields.error && <Loading/>}
    <PageControls result={users}/><ReferencePages result={dirs}/>
    {fields.hasMore && <More busy={fields.busy} more={fields.more}/>}
    <Notice error={fields.error}/>
  </>;
  return {controls, support};
}

function CreateFields({project, typeId}: {project: Project; typeId: string}) {
  const {t} = useText();
  const {controls, support} = useCustomCreateFields(project, typeId, null);
  return <>
    {Object.keys(controls).length > 0 && <fieldset className="cf-create">
      <legend>{t('customfields.fields')}</legend>
      {Object.entries(controls).map(([id, control]) => <Fragment key={id}>{control}</Fragment>)}
    </fieldset>}
    {support}
  </>;
}

type ColumnContext = {fields:CustomFieldDefinition[]; people:Person[]; references:References; versions:VersionChoice[]};
async function allPages<T>(path: string) {
  const items:T[] = [];
  let cursor:string|undefined;
  do {
    const result = await page<T>(path,cursor);
    items.push(...result.items);
    cursor = result.nextCursor ?? undefined;
  } while (cursor);
  return items;
}
// Cells share the effective type catalog within a project.
const contexts = new Map<string,{promise:Promise<ColumnContext>; subscribers:number}>();
function columnContext(projectId: string,typeId: string,userId: string) {
  const key = userId + '/' + projectId + '/' + typeId;
  let entry = contexts.get(key);
  if (!entry) {
    const promise = allPages<CustomFieldDefinition>(projectFields(projectId) + '?typeId=' + typeId).then(async (fields) => {
      const [people,projects,versions] = await Promise.all([
        fields.some(({kind}) => usesPeople(kind))
          ? allPages<RosterMember>('/projects/' + projectId + '/members').then((members) =>
            members.map(({userId: id,name,active}) => ({id,name,active}))) : [],
        fields.some(({kind}) => kind === 'project') ? allPages<Person>('/projects') : [],
        fields.some(field => isVersionCustomField(field.kind))
          ? Promise.all(['', '?status=archived'].map(query => allPages<VersionChoice>(projectVersionsPath(projectId) + '/options' + query)))
              .then(pages => pages.flat(), (error: unknown) => {
                if (['FORBIDDEN', 'NOT_FOUND'].includes(codeOf(error))) return [];
                throw error;
              })
          : [],

      ]);
      return {fields,people,versions,references:{groups:[],projects}};
    });
    entry = {promise,subscribers:0};
    contexts.set(key,entry);
  }
  entry.subscribers++;
  return {promise:entry.promise, release:() => {if (--entry.subscribers === 0) contexts.delete(key);}};
}
function CustomColumn({issue}: {issue:IssueSummary}) {
  const {user} = useSession();
  const {t} = useText();
  const key = user?.id + '/' + issue.projectId + '/' + issue.typeId;
  const values = customValues(issue.extensions);
  const hasValues = Object.keys(values).length > 0;
  const [state,setState] = useState<{key:string;data?:ColumnContext;error?:string}>();
  useEffect(() => {
    if (!hasValues || !user?.id) return;
    const context = columnContext(issue.projectId,issue.typeId,user.id);
    let active = true;
    void context.promise.then((data) => {if (active) setState({key,data});},(e) => {if (active) setState({key,error:codeOf(e)});});
    return () => {active = false; context.release();};
  },[issue.projectId,issue.typeId,user?.id,key,hasValues]);
  if (!hasValues) return <span className="issue-muted">{t('issues.none')}</span>;
  if (state?.key !== key) return <span className="issue-muted">{t('customfields.loading')}</span>;
  if (state.error) return <Notice error={state.error}/>;
  const references = state.data && withStoredGroupNames(state.data.references,issue.extensions);
  return <dl className="cf-cell">{state.data?.fields.filter((f) => values[f.id] != null).map((f) =>
    <div key={f.id}><dt>{f.name}</dt><dd><ValueDisplay options={f.options} kind={f.kind} value={values[f.id]} people={state.data?.people}
      versions={state.data?.versions} references={references} renderer={f.renderer} pluginType={f.pluginType} compact/></dd></div>)}</dl>;
}

export default {
  columns:[{id:'customFields',label:'customfields.fields',Cell:CustomColumn}],
  createFields:[{id:'customFields',Field:CreateFields,read:readFields}],
} satisfies IssueWebExtensions;
