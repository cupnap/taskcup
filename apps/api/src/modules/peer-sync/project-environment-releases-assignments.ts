import {syncComponentAssignments} from '../components';
import {syncVersionAssignments} from '../releases';
import {requireLiveMutationToken} from '../../core/token-admission';
import {resolveIssueScreens} from '../screens';
import type {Transaction} from '../../core';
import type {EnvironmentDestination,EnvironmentWriter} from './project-environment-write';
import {reportProblems} from './project-reports';

type Kind='fixVersions'|'affectedVersions'|'components';
type Pending={id:string;field:Kind;ids:string[];remote:string};
type Stored={id:string;field:Kind;ids:string[];baseline:string[]|null;binding:string;type:string};
type Assignment=Pending & {binding:string};

async function memberships(tx:Transaction,target:EnvironmentDestination,input:Pending[]) {
  const {rows}=await tx.client.query<Stored>(`SELECT d.id,d.field,b.id AS binding,i.type_id AS type,r.baseline,
    CASE WHEN d.field='components' THEN ARRAY(SELECT component_id FROM issue_components WHERE issue_id=i.id ORDER BY component_id)
    ELSE ARRAY(SELECT version_id FROM release_issue_versions WHERE issue_id=i.id AND field=d.field ORDER BY version_id) END AS ids
    FROM jsonb_to_recordset($3::jsonb) d(id uuid,field text) JOIN issues i ON i.id=d.id AND i.project_id=$1
    JOIN peer_sync_bindings b ON b.issue_id=i.id AND b.site_id=$2
    LEFT JOIN peer_project_environment_values r ON r.binding_id=b.id AND r.kind=d.field`,
  [target.projectId,target.siteId,JSON.stringify(input)]);
  return new Map(rows.map(row=>[row.id+row.field,row]));
}

async function applyAssignments(tx:Transaction,target:EnvironmentDestination,changes:Assignment[],receipts:Assignment[]) {
  await syncVersionAssignments(tx,target.projectId,changes.flatMap(row=>row.field==='components'?[]:[{...row,field:row.field}]));
  await syncComponentAssignments(tx,target.projectId,changes.filter(row=>row.field==='components'));
  if (receipts.length) await tx.client.query(`INSERT INTO peer_project_environment_values(binding_id,kind,baseline)
    SELECT binding,field,ids FROM jsonb_to_recordset($1::jsonb) d(binding uuid,field text,ids jsonb)
    ON CONFLICT(binding_id,kind) DO UPDATE SET baseline=excluded.baseline`,[JSON.stringify(receipts)]);
}

export const writeReleaseAssignments:NonNullable<EnvironmentWriter['issues']>=async(tx,actor,target,rows,store)=>{
  const input:Pending[]=[];
  for (const {issueId:id,issue} of rows) {
    for (const field of ['fixVersions','affectedVersions','components'] as const) {
      const ids=issue.environment?.[field];
      if (ids) input.push({id,field,ids,remote:issue.id});
    }
  }
  if (!input.length) return;
  const {rows:references}=await tx.client.query<{kind:string;remote_id:string;local_id:string}>(`SELECT kind,remote_id,local_id
    FROM peer_project_environment_refs r WHERE site_id=$1 AND remote_id=ANY($2) AND
    ((kind='versions' AND EXISTS(SELECT FROM release_versions WHERE id=r.local_id AND project_id=$3))
    OR (kind='components' AND EXISTS(SELECT FROM project_components WHERE id=r.local_id AND project_id=$3)))`,
  [target.siteId,[...new Set(input.flatMap(row=>row.ids))],target.projectId]);
  const refs=new Map(references.map(row=>[row.kind+':'+row.remote_id,row.local_id]));
  const stored=await memberships(tx,target,input);
  const fresh=new Set(rows.filter(row=>row.fresh).map(row=>row.issueId));
  const editable=await store.access.can(actor,'issue.edit',{projectId:target.projectId,
    issueIds:rows.filter(r=>!r.fresh).map(r=>r.issueId)},tx.client,'write');
  const componentsVisible=!input.some(row=>row.field==='components') ||
    await store.access.can(actor,'components.view',{projectId:target.projectId},tx.client,'read');
  const screens=new Map<string,Awaited<ReturnType<typeof resolveIssueScreens>>>();
  const problems:{id:string;reason:string}[]=[],changes:Assignment[]=[],receipts:Assignment[]=[];
  for (const row of input) {
    const current=stored.get(row.id+row.field);
    if (!current) continue;
    const ids=[...new Set(row.ids.map(id=>refs.get((row.field==='components'?'components:':'versions:')+id)))];
    if (!ids.every((id):id is string=>!!id)) {problems.push({id:row.remote,reason:'unmapped'});continue;}
    ids.sort();
    const equal=ids.join()===current.ids.join();
    if (current.baseline && equal && ids.join()===current.baseline.join()) continue;
    if (!equal && (current.baseline??[]).join()!==current.ids.join()) {problems.push({id:row.remote,reason:'conflict'});continue;}
    const assignment={...row,ids,binding:current.binding};
    if (!equal) {
      if (!screens.has(current.type)) screens.set(current.type,await resolveIssueScreens(tx.client,target.projectId,current.type));
      const screen=screens.get(current.type)?.[fresh.has(row.id)?'create':'edit'];
      if (!fresh.has(row.id) && !editable.has(row.id) || row.field==='components' && !componentsVisible ||
          screen && (!screen.tabs.some(tab=>tab.fields.includes(row.field)) || !ids.length && screen.required.includes(row.field))) {
        problems.push({id:row.remote,reason:'unmapped'});continue;
      }
      changes.push(assignment);
    }
    receipts.push(assignment);
  }
  if (changes.length) await requireLiveMutationToken(tx.client,actor,target.projectId);
  await applyAssignments(tx,target,changes,receipts);
  await reportProblems(tx,target.siteId,problems);
};
