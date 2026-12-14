import {
  fieldHelperOperations, idSchema, screenCreateFields, screenEditFields, type Actor, type FieldHelperResult,
  type Issue, type ScreenField,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {resourceNotFound, type AccessService} from '../../core';
import {resolveIssueScreens, resolveScreenLayout} from '../screens';

type Connection = Pick<PoolClient, 'query'>;
type Item = Pick<Issue, 'id' | 'key' | 'projectId' | 'typeId' | 'type' | 'archived' | 'archivedAt'>;
type FieldConfiguration = FieldHelperResult['configuration'];
type Field = FieldConfiguration & {name: string};
type Operation = typeof fieldHelperOperations[number];
type ScreenReason = FieldHelperResult['screens'][number]['reason'];

const coreCreate = new Set<string>(screenCreateFields);
const coreEdit = new Set<string>(screenEditFields);
const epicFields = new Set<string>(['epicName', 'epicColor', 'epicStatus']);

export const fieldOwnerFilter = (project: string) => `(d.owner_project_id IS NULL OR d.owner_project_id=${project})`;

async function fieldConfiguration(client: Connection, {projectId, typeId}: Item, field: ScreenField): Promise<Field> {
  if (!idSchema.safeParse(field).success) {
    return {name: field, reason: 'visible', scheme: null, context: null, configuration: null, required: field === 'title'};
  }
  const {rows: [result]} = await client.query<Field>(
    `SELECT d.name, CASE WHEN NOT customfield_applies(d,$1,$2) THEN 'context'
       WHEN customfield_visible(d,$1,$2) THEN 'visible' ELSE 'hidden' END AS reason,
       CASE WHEN s.id IS NOT NULL THEN jsonb_build_object('id',s.id,'name',s.name) END AS scheme,
       CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('id',c.id,'name',c.name) END AS configuration,
       CASE WHEN ctx.id IS NOT NULL THEN jsonb_build_object('id',ctx.id,'name',ctx.name) END AS context,
       coalesce(r.required,d.required) AS required
     FROM customfield_definitions d
     LEFT JOIN customfield_project_schemes a ON a.project_id=$1
     LEFT JOIN customfield_schemes s ON s.id=a.scheme_id
     LEFT JOIN customfield_configurations c ON c.id=customfield_configuration($1,$2)
     LEFT JOIN customfield_configuration_rules r ON r.field_id=d.id AND r.configuration_id=c.id
     LEFT JOIN LATERAL (
       SELECT x.id,x.name FROM customfield_contexts x WHERE x.field_id=d.id
         AND customfield_context_matches(x.project_ids,x.type_ids,$1,$2)
       ORDER BY x.id FETCH FIRST 1 ROW ONLY
     ) ctx ON true
     WHERE d.id=$3 AND ${fieldOwnerFilter('$1')}`, [projectId, typeId, field],
  );
  if (!result) throw resourceNotFound();
  return {...result, required: result.reason === 'visible' && result.required};
}

async function operationRestrictions(client: Connection, access: AccessService, actor: Actor, issue: Item,
  field: ScreenField): Promise<Partial<Record<Operation, ScreenReason>>> {
  const {projectId, id: issueId, type} = issue;
  if ((epicFields.has(field) && !type.epic) || (field === 'parentId' && type.epic))
    return {create: 'notApplicable', edit: 'notApplicable', view: 'notApplicable'};
  if (field === 'securityLevelId' && type.subtask) return {create: 'notApplicable', edit: 'notApplicable'};
  const restrictions: Partial<Record<Operation, ScreenReason>> = {};
  if (!await access.can(actor, 'issue.create', {projectId}, client, 'write')) restrictions.create = 'permission';
  if (issue.archived || issue.archivedAt || !await access.can(actor, 'issue.edit', {projectId, issueId}, client, 'write'))
    restrictions.edit = 'permission';
  if (field === 'assigneeId' || field === 'securityLevelId') {
    const action = field === 'assigneeId' ? 'issue.assign' : 'permissions.security';
    if (!restrictions.create && !await access.can(actor, action, {projectId}, client, 'write')) restrictions.create = 'permission';
    if (!restrictions.edit && !await access.can(actor, action, {projectId, issueId}, client, 'write')) restrictions.edit = 'permission';
  }
  if (!idSchema.safeParse(field).success) {
    if (!restrictions.create && !coreCreate.has(field)) restrictions.create = 'readOnly';
    if (!restrictions.edit && !coreEdit.has(field)) restrictions.edit = 'readOnly';
  }
  return restrictions;
}

export async function diagnoseField(client: Connection, access: AccessService, actor: Actor, issue: Item,
  fieldId: ScreenField): Promise<FieldHelperResult> {
  const {projectId, typeId} = issue;
  const {name, ...configuration} = await fieldConfiguration(client, issue, fieldId);
  const resolved = await resolveIssueScreens(client, projectId, typeId);
  const layout = await resolveScreenLayout(client, projectId, typeId);
  const restrictions = await operationRestrictions(client, access, actor, issue, fieldId);
  const screens: FieldHelperResult['screens'] = fieldHelperOperations.map(operation => {
    const screen = resolved[operation];
    const tab = screen?.tabs.find(tab => tab.fields.includes(fieldId))?.name ?? null;
    return {
      operation, tab, screen: screen ? {id: screen.id, name: screen.name} : null,
      reason: configuration.reason !== 'visible' ? 'notAvailable'
        : restrictions[operation] ?? (screen ? tab === null ? 'notListed' : 'listed' : 'builtIn'),
      required: (operation !== 'view' && configuration.reason === 'visible') &&
        (configuration.required || !!screen?.required.includes(fieldId)),
    };
  });
  const section = layout.fields.find(({field}) => field === fieldId)?.section ?? null;
  const view = screens.find(screen => screen.operation === 'view');
  const reason = configuration.reason !== 'visible' || view?.reason === 'notApplicable' ? 'notAvailable'
    : view?.reason === 'notListed' ? 'notOnViewScreen'
    : section === 'hidden' || section === 'empty' ? section
    : section ? 'visible' : 'default';
  return {issueKey: issue.key, field: {id: fieldId, name}, configuration, screens, layout: {reason, section}};
}
