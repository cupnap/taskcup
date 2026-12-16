import {storyPointsSchema,type Actor} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {restoreStoryPoints} from '../boards';
import {resolveIssueScreens} from '../screens';
import type {EnvironmentIssue} from './project-environment';
import type {EnvironmentDestination} from './project-environment-write';
import {reportProblems} from './project-reports';
import type {PeerSyncStore} from './sync-store';

type EstimateRow={id:string;binding:string;type:string;points:number|null;baseline:number|null;known:boolean};

export async function writeSprintEstimates(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore) {
  const withFields=rows.filter(row=>row.issue.environment?.fields);
  if (!withFields.length) return;
  const {rows:fields}=await tx.client.query<{id:string}>(`SELECT f->>'id' AS id FROM peer_project_passes p,
    jsonb_array_elements(p.environment->'fields') f WHERE p.site_id=$1 AND f->>'service'='estimate'
    AND f->>'kind'='number' AND f->>'readable' IS DISTINCT FROM 'false'`,[target.siteId]);
  const ids=fields.filter(f=>!Object.hasOwn(target.mapping.fields??{},f.id)).map(f=>f.id);
  if (!ids.length) return;
  const incoming=new Map(withFields.filter(({issue})=>ids.some(id=>Object.hasOwn(issue.environment!.fields!,id))).map(row=>[row.issueId,row]));
  if (!incoming.size) return;
  const edits=await store.access.can(actor,'issue.edit',{projectId:target.projectId,issueIds:[...incoming.keys()]},tx.client,'write');
  const {rows:current}=await tx.client.query<EstimateRow>(`SELECT i.id,b.id AS binding,i.type_id AS type,i.story_points AS points,
    (v.baseline #>> '{}')::float8 AS baseline,v.binding_id IS NOT NULL AS known FROM peer_sync_bindings b
    JOIN issues i ON i.id=b.issue_id LEFT JOIN peer_project_environment_values v ON v.binding_id=b.id AND v.kind='estimate'
    WHERE b.site_id=$1 AND b.issue_id=ANY($2) AND i.project_id=$3 AND i.archived_at IS NULL AND i.deleted_at IS NULL`,
    [target.siteId,[...incoming.keys()],target.projectId]);
  const screens=new Map<string,Awaited<ReturnType<typeof resolveIssueScreens>>>();
  for (const type of new Set(current.map(row=>row.type))) screens.set(type,await resolveIssueScreens(tx.client,target.projectId,type));
  const saved:{id:string;binding:string;points:number|null}[]=[],changed:typeof saved=[],problems:{id:string;reason:string}[]=[];
  for (const row of current) {
    const source=incoming.get(row.id)!;
    const screen=screens.get(row.type)?.[source.fresh?'create':'edit'];
    const values=ids.flatMap(id=>Object.hasOwn(source.issue.environment!.fields!,id)?[source.issue.environment!.fields![id]]:[]);
    const nonempty=[...new Set(values.filter(v=>v!=null))];
    const parsed=storyPointsSchema.safeParse(nonempty[0]??null);
    if ((!source.fresh && !edits.has(row.id)) || screen && !screen.tabs.some(tab=>tab.fields.includes('storyPoints')) ||
      nonempty.length>1 || !parsed.success || parsed.data===null && screen?.required.includes('storyPoints')) {
      problems.push({id:source.issue.id,reason:'unmapped'});continue;
    }
    if (row.points!==row.baseline) {problems.push({id:source.issue.id,reason:'conflict'});continue;}
    const write={id:row.id,binding:row.binding,points:parsed.data};
    if (!row.known || row.points!==write.points) saved.push(write);
    if (row.points!==write.points) changed.push(write);
  }
  await restoreStoryPoints(tx,target.projectId,changed);
  if (saved.length) await tx.client.query(`INSERT INTO peer_project_environment_values(binding_id,kind,baseline)
    SELECT binding,'estimate',coalesce(to_jsonb(points),'null'::jsonb) FROM jsonb_to_recordset($1::jsonb) x(binding uuid,points float8)
    ON CONFLICT(binding_id,kind) DO UPDATE SET baseline=excluded.baseline`,[JSON.stringify(saved)]);
  await reportProblems(tx,target.siteId,problems);
}
