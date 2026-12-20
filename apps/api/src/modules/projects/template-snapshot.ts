import {randomUUID} from 'node:crypto';
import {defaultProjectName, idSchema, type Board, type IssueStatusCategory, type Project, type ScreenLayout, type WorkflowScheme} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, type Transaction} from '../../core';
import {closedFields} from '../customfields';
import {
  mapWorkflowFields, projectWorkflowDefinition, validateWorkflowReferences, workflowCustomFields, WorkflowPublication, workflowTypeBindings,
} from '../workflow';

type Connection = Pick<PoolClient,'query'>;
type TypeSelection = {typeIds:string[]; defaultTypeId:string};
type PrioritySelection = {priorityIds:string[]; defaultPriorityId:string};
type WorkType = {id:string; name:string; description:string; icon:string|null; position:number; level:string; hierarchyOverride:number|null};
type FieldContext = {name:string; typeIds:string[]; options:unknown; defaultValue:unknown};
type LocalField = {
  id:string; name:string; kind:string; typeIds:string[]; required:boolean; options:unknown; defaultValue:unknown;
  renderer:string|null; description:string; helpText:string; contexts:FieldContext[];
};
type Layout = {typeId:string; fields:ScreenLayout['fields']};
type BoardColumn = {name:string; position:number; wipLimit:number|null; backlog:boolean; statusIds:string[];
  stockStatusCategory?:IssueStatusCategory|null};
export type TemplateBoard = {
  name:string; stockName?:boolean; kind:Board['kind']; swimlanes?:'none'|'assignee'|'epic'; columns?:BoardColumn[];
};
type Description = {typeId:string; description:string};
export type TemplateSnapshot = TypeSelection & PrioritySelection & {
  localTypes:WorkType[]; workflow:WorkflowScheme; fields:LocalField[]; layouts:Layout[]; descriptions:Description[];
  board:TemplateBoard; features:NonNullable<Project['features']>; assignLead:boolean;
  closedFields?:string[];
};
const shareConflict = () => new ApiError(409,'CONFLICT','Project configuration references data scoped to another project');
const referencesPeople = new Set(['user','users','group','groups','project','version','versions']);

export async function selection(client:Connection, projectId:string) {
  const {rows:[config]} = await client.query<TypeSelection & PrioritySelection>(`SELECT
    types.default_id AS "defaultTypeId", priorities.default_id AS "defaultPriorityId",
    ARRAY(SELECT t.catalogue_id FROM issue_types t WHERE t.project_id=a.project_id AND t.available ORDER BY t.position,t.id) AS "typeIds",
    ARRAY(SELECT p.id FROM project_issue_priorities p WHERE p.project_id=a.project_id ORDER BY p.position,p.id) AS "priorityIds"
    FROM issue_config_projects a
    JOIN issue_config_schemes types ON types.id=a.type_scheme_id
    JOIN issue_config_schemes priorities ON priorities.id=a.priority_scheme_id
    WHERE a.project_id=$1`, [projectId]);
  return config!;
}

export async function portableWorkflow(client:Connection, source:string, local:WorkflowScheme) {
  const types = new Map((await workflowTypeBindings(client,source)).map(type=>[type.id,type.catalogueId]));
  return {...local,workflows:local.workflows.flatMap(flow=> {
    const typeIds = flow.typeIds.flatMap(id=>types.get(id) ?? []);
    return !flow.typeIds.length || typeIds.length ? [{...flow,typeIds}] : [];
  })};
}

export async function snapshot(client:Connection, projectId:string, workflow:WorkflowScheme):Promise<TemplateSnapshot> {
  const config = await selection(client,projectId);
  const {rows:localTypes} = await client.query<WorkType>(`SELECT c.id,c.name,c.description,c.icon,c.position,c.level,
    c.hierarchy_override AS "hierarchyOverride" FROM issue_type_catalogue c WHERE c.team_project_id=$1 AND c.retired_at IS NULL`,[projectId]);
  // A field the source of the project closed goes along only where a rule names it, without its default values.
  const closed = await closedFields(client,projectId);
  const ruled = [...workflowCustomFields(workflow)].filter(id=>closed.has(id));
  const {rows:fields} = await client.query<LocalField>(`SELECT f.id,f.name,f.kind,f.required,f.options,
      f.default_value AS "defaultValue",f.renderer,f.description,f.help_text AS "helpText",
      ARRAY(SELECT t.catalogue_id FROM issue_types t WHERE t.project_id=$1 AND t.id=ANY(f.type_ids)) AS "typeIds",
      coalesce((SELECT jsonb_agg(jsonb_build_object('name',c.name,'options',c.options,'defaultValue',c.default_value,
        'typeIds',ARRAY(SELECT t.catalogue_id FROM issue_types t WHERE t.project_id=$1 AND t.id=ANY(c.type_ids))) ORDER BY c.id)
        FROM customfield_contexts c WHERE c.field_id=f.id AND (cardinality(c.project_ids)=0 OR $1=ANY(c.project_ids))),'[]') AS contexts
      FROM customfield_definitions f WHERE f.owner_project_id=$1 AND f.kind<>'hidden-switch' AND f.id<>ALL($2::uuid[])
      AND (cardinality(f.type_ids)=0 OR EXISTS(SELECT FROM issue_types t WHERE t.project_id=$1 AND t.id=ANY(f.type_ids)))
      ORDER BY f.id`,[projectId,[...closed.keys()].filter(id=>!ruled.includes(id))]);
  const {rows:layouts} = await client.query<Layout>(`SELECT t.catalogue_id AS "typeId",l.fields FROM issue_screen_layouts l
    JOIN issue_types t ON t.id=l.type_id WHERE l.project_id=$1 ORDER BY l.type_id`,[projectId]);
  const {rows:descriptions} = await client.query<Description>(`SELECT t.catalogue_id AS "typeId",d.description
    FROM issue_ops_description_templates d JOIN issue_types t ON t.id=d.type_id WHERE d.project_id=$1 ORDER BY d.type_id`,[projectId]);
  const {rows:[metadata]} = await client.query<Pick<TemplateSnapshot,'features'|'assignLead'>>(`SELECT p.features,
    p.component_default_to_lead AS "assignLead" FROM projects p WHERE p.id=$1`,[projectId]);
  const {rows:[board]} = await client.query<TemplateBoard>(`SELECT b.name,b.stock_name AS "stockName",b.kind,b.swimlanes,
    (SELECT jsonb_agg(jsonb_build_object('name',c.name,'position',c.position,'wipLimit',c.wip_limit,'backlog',c.backlog,
      'stockStatusCategory',c.stock_status_category,
      'statusIds',ARRAY(SELECT m.status_id FROM board_column_statuses m WHERE m.column_id=c.id AND m.project_id=$1)) ORDER BY c.position)
      FROM board_columns c WHERE c.board_id=b.id) AS columns
    FROM boards b WHERE b.project_id=$1 AND b.filter_id IS NULL AND b.location_user_id IS NULL
      AND coalesce(b.location_project_id,b.project_id)=$1 ORDER BY b.id LIMIT 1`,[projectId]);
  return {...config,...metadata!,board:board ?? {name:defaultProjectName('board'),stockName:true,kind:'kanban'},
    localTypes,descriptions,layouts:layouts.map(layout=>({...layout,fields:layout.fields.filter(({field})=>!closed.has(field))})),
    fields:fields.map(field=>closed.has(field.id) ? {...field,defaultValue:null,contexts:field.contexts.map(context=>({...context,defaultValue:null}))} : field),
    ...(ruled.length && {closedFields:ruled}),workflow:await portableWorkflow(client,projectId,workflow)};
}

function localTypeIds(typeIds:readonly string[], types:Map<string,string>) {
  const ids = typeIds.flatMap(id=>types.get(id) ?? []);
  return typeIds.length && !ids.length ? null : ids;
}

export async function installSnapshotFields(
  client:Connection, projectId:string, config:TemplateSnapshot, typeMappings:Map<string,string>,
) {
  const types = new Map((await workflowTypeBindings(client,projectId)).filter(type=>type.available).map(type=>[type.catalogueId,type.id]));
  for (const [old,current] of typeMappings) {
    const local = types.get(current);
    if (local) types.set(old,local);
  }
  const fieldIds = new Map<string,string>();
  for (const field of config.fields) {
    const typeIds = localTypeIds(field.typeIds,types);
    if (!typeIds) continue;
    const defaultValue = (value:unknown) => referencesPeople.has(field.kind) || value==null ? null : JSON.stringify(value);
    const {rows:[inserted]} = await client.query<{id:string}>(`INSERT INTO customfield_definitions(
      owner_project_id,name,kind,type_ids,required,options,default_value,renderer,description,help_text)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,[projectId,field.name,field.kind,typeIds,field.required,
      JSON.stringify(field.options),defaultValue(field.defaultValue),field.renderer,field.description,field.helpText]);
    fieldIds.set(field.id,inserted!.id);
    for (const context of field.contexts) {
      const typeIds = localTypeIds(context.typeIds,types);
      if (!typeIds) continue;
      await client.query(`INSERT INTO customfield_contexts(field_id,name,project_ids,type_ids,options,default_value)
        VALUES($1,$2,ARRAY[$3::uuid],$4,$5,$6)`,[inserted!.id,context.name,projectId,typeIds,JSON.stringify(context.options),defaultValue(context.defaultValue)]);
    }
  }
  const fields = [...new Set(config.layouts.flatMap(layout=>layout.fields.map(field=>field.field)))];
  const linked = fields.filter(field=>idSchema.safeParse(field).success && !fieldIds.has(field));
  const {rows:sharedFields} = await client.query<{id:string;typeId:string}>(`SELECT d.id,t.id AS "typeId" FROM customfield_definitions d
    JOIN issue_types t ON t.project_id=$1 AND t.available WHERE d.id=ANY($2::uuid[]) AND customfield_visible(d,$1,t.id)`,[projectId,linked]);
  const usable = new Set(sharedFields.map(({id,typeId})=>id+'/'+typeId));
  for (const layout of config.layouts) {
    const typeId = types.get(layout.typeId);
    if (!typeId) continue;
    const fields = layout.fields.flatMap(field=> {
      const copied = fieldIds.get(field.field);
      return copied ? [{...field,field:copied}]
        : !idSchema.safeParse(field.field).success || usable.has(field.field+'/'+typeId) ? [field] : [];
    });
    await client.query(`INSERT INTO issue_screen_layouts(project_id,type_id,fields,version) VALUES($1,$2,$3,1)`,
      [projectId,typeId,JSON.stringify(fields)]);
  }
  for (const item of config.descriptions) {
    const typeId = types.get(item.typeId);
    if (typeId) await client.query('INSERT INTO issue_ops_description_templates(project_id,type_id,description) VALUES($1,$2,$3)',
      [projectId,typeId,item.description]);
  }
  return fieldIds;
}

export function remapWorkflow(workflow:WorkflowScheme, types:Map<string,string>, fields:Map<string,string>) {
  return mapWorkflowFields({...workflow,workflows:workflow.workflows.map(flow=>({...flow,typeIds:flow.typeIds.map(id=>types.get(id) ?? id)}))},
    id=>fields.get(id) ?? id);
}

export async function installWorkflow(tx:Transaction, publication:WorkflowPublication, projectId:string,
  definition:WorkflowScheme, board:TemplateBoard, sharedId?:string) {
  const {client} = tx;
  const statusIds = Object.fromEntries(definition.statuses.map(({id})=>[id,randomUUID()]));
  const scheme = projectWorkflowDefinition(definition,await workflowTypeBindings(client,projectId),statusIds);
  try {await validateWorkflowReferences(client,projectId,scheme);} catch (error) {
    if (error instanceof ApiError && error.getStatus() < 500) throw shareConflict();
    throw error;
  }
  await client.query('DELETE FROM board_columns WHERE board_id IN (SELECT id FROM boards WHERE project_id=$1)',[projectId]);
  await publication.installStatuses(tx,projectId,scheme);
  await publication.retireStatuses(client,projectId,scheme.statuses.map(({id})=>id));
  await client.query(`UPDATE workflow_schemes SET live=$2,shared_scheme_id=$3,shared_status_ids=$4 WHERE project_id=$1`,
    [projectId,scheme,sharedId ?? null,sharedId ? statusIds : {}]);
  await client.query('UPDATE boards SET name=$2,kind=$3,swimlanes=$4,stock_name=$5 WHERE project_id=$1',
    [projectId,board.name,board.kind,board.swimlanes ?? 'none',board.stockName ?? false]);
  const columns = board.columns?.length ? board.columns.map(column=>({...column,
    statusIds:column.statusIds.flatMap(id=>statusIds[id] ?? []),
  })) : scheme.statuses.map(({id,name},position)=>({name,position,wipLimit:null,backlog:false,statusIds:[id]}));
  await client.query(`WITH configuration AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS c(name text,position int,"wipLimit" int,backlog boolean,"statusIds" uuid[],"stockStatusCategory" text)
    ), columns AS (
      INSERT INTO board_columns(board_id,name,position,wip_limit,backlog,stock_status_category)
      SELECT b.id,c.name,c.position,c."wipLimit",c.backlog,c."stockStatusCategory" FROM boards b CROSS JOIN configuration c
      WHERE b.project_id=$1 RETURNING id,board_id,position
    ) INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
    SELECT $1,c.board_id,c.id,status FROM columns c JOIN configuration d USING(position)
    CROSS JOIN LATERAL unnest(d."statusIds") status`,[projectId,JSON.stringify(columns)]);
}
