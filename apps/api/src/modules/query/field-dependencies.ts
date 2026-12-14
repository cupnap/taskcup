import type {Actor, SiteFieldDependency} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError} from '../../core';
import {storedFieldTokens} from './stored-fields';

type Resource = Pick<SiteFieldDependency,'id'|'name'> & {
  containerId?: string;
  containerName?: string | null;
  queries?: readonly (string | null)[];
  columns?: readonly string[];
  readable: boolean;
  projectId?: string | null;
  filterId?: string | null;
};
type Use = {projectId:string|null;named:boolean;details?:SiteFieldDependency};
type Connection = Pick<PoolClient,'query'>;

type Source = (context: {
  client: Connection;
  access: AccessService;
  actor: Actor;
  bind: (sql: string, values: readonly unknown[]) => string;
  read: <Row extends Resource = Resource>(sql: string) => Promise<Row[]>;
}) => Promise<Resource[]>;

// Providers return every live configuration, marking which names are readable
// by this actor. A hidden query still protects the field from maintenance.
const sources = new Map<SiteFieldDependency['kind'],Source>();

export function registerStoredQueryDependencies(kind: SiteFieldDependency['kind'], source: Source) {
  if (sources.has(kind)) throw Error('Duplicate stored query dependency source: '+kind);
  sources.set(kind,source);
}

function tokens({queries = [], columns = []}: Resource) {
  const {ids,names} = storedFieldTokens(null,columns);
  for (const q of queries) {
    if (!q) continue;
    try {
      const parsed = storedFieldTokens(q,[]);
      ids.push(...parsed.ids);
      names.push(...parsed.names);
    } catch (error) {
      // A legacy record may predate the current parser.
      if (!(error instanceof ApiError) || error.getStatus() !== 400) throw error;
    }
  }
  return {ids:[...new Set(ids)],names:[...new Set(names)]};
}

export const possibleStoredFieldReferences = (q: string) =>
  `(strpos(lower(${q}),'cf[')>0 OR ${q} LIKE '%"%' OR ${q} LIKE '%''%')`;

export async function storedFieldUses(client: Connection, access: AccessService, actor: Actor, fieldId?: string) {
  const rows: (Resource & {kind:SiteFieldDependency['kind']})[] = [];
  for (const [kind,source] of sources) {
    const values: unknown[] = [];
    const resources = await source({
      client, access, actor,
      bind(sql, parameters) {
        const offset = values.length;
        values.push(...parameters);
        return sql.replace(/\$(\d+)/g,(_,index: string) => '$'+(offset+Number(index)));
      },
      async read<Row extends Resource>(sql: string) {
        return (await client.query<Row>(sql,values)).rows;
      },
    });
    for (const resource of resources) rows.push({...resource,kind});
  }
  const parsed = rows.map(row => ({row,...tokens(row)}));
  const filterReferences = new Map(parsed.filter(({row}) => row.kind==='saved-filter').map(value => [value.row.id,value]));
  const entries = parsed.flatMap(({row,ids,names},index) => {
    const source = row.filterId ? filterReferences.get(row.filterId) : undefined;
    if (source) {
      row.readable = row.readable && source.row.readable;
      if (!row.projectId) row.projectId = source.row.projectId;
      ids = [...ids,...source.ids];
      names = [...names,...source.names];
    }
    if (!ids.length && !names.length) return [];
    return [{index,ids,names,project:row.projectId ?? null}];
  });
  if (!entries.length) return new Map<string,Use[]>();
  const {rows: matches} = await client.query<{id:string;index:number;named:boolean;narrowProjectId:string|null}>(`
    SELECT d.id,r.index,lower(d.name)=ANY(r.names) AS named,
      CASE WHEN r.project IS NOT NULL AND customfield_applies(d,r.project,NULL) THEN r.project END AS "narrowProjectId"
    FROM jsonb_to_recordset($1::jsonb) AS r(index integer,ids uuid[],names text[],project uuid)
    JOIN customfield_definitions d ON d.kind<>'hidden-switch' AND (d.id=ANY(r.ids) OR lower(d.name)=ANY(r.names))
    WHERE ($2::uuid IS NULL OR d.id=$2)`,
  [JSON.stringify(entries),fieldId ?? null]);
  const byField = new Map<string,Use[]>();
  for (const {id,index,named,narrowProjectId} of matches) {
    const {row} = parsed[index]!;
    const {kind} = row;
    const uses = byField.get(id) ?? [];
    // A quick filter can compile by resolving a field from another project.
    // Protect the binding, but exclude an unsafe localization.
    uses.push({projectId:narrowProjectId,named,...(row.readable && {details:{
      kind,id:row.id,name:row.name,containerId:row.containerId ?? row.id,...(row.containerName && {containerName:row.containerName}),
    }})});
    byField.set(id,uses);
  }
  return byField;
}

export function visibleFieldUses(uses: readonly Use[] = []) {
  return uses.flatMap(({details}) => details ?? []).sort((a,b) =>
    a.kind.localeCompare(b.kind) || (a.containerName ?? a.name).localeCompare(b.containerName ?? b.name) || a.id.localeCompare(b.id));
}

export async function requireNoStoredFieldUses(client: Connection,access: AccessService,actor: Actor,id: string,namedOnly = false) {
  const uses = (await storedFieldUses(client,access,actor,id)).get(id)?.filter(use => !namedOnly || use.named);
  if (!uses?.length) return;
  const visible = visibleFieldUses(uses);
  throw new ApiError(409,'CUSTOMFIELD_IN_USE','Saved queries use this field',visible.length ? {dependencies:visible} : undefined);
}
