import {canonicalJson,customFieldChoices,documentReferences,type Actor,type CustomFieldDefinition,type CustomFieldValue} from '@taskcup/shared';
import {resolveIssueScreens} from '../screens';
import {requireLiveMutationToken} from '../../core/token-admission';
import {ApiError,type Transaction} from '../../core';
import {applicableFields,noteKnownValues,noteUnknownValues,pendingFieldTransfers,storeProjectFieldChanges,validatedValue,type ValueKey} from '../customfields';
import {assigneePlaces,type AssigneePlaces} from './project-environment-assignees';
import type {EnvironmentIssue,SourceField,SourceFieldValue} from './project-environment';
import type {EnvironmentDestination,EnvironmentWriter} from './project-environment-write';
import type {FieldAbsence} from './project-environment-absence';
import {bringsField,noteFieldAnswers} from './project-environment-fields-unlisted';
import {expandOptions,optionValue,type OptionLabels} from './project-environment-fields-options';
import {reportIssueGaps} from './project-environment-gaps';
import {reportProblems} from './project-reports';
import type {PeerSyncStore} from './sync-store';

// Declared: the source lists the field. Awaited: it left the field out, and nothing confirms yet that it is closed.
type Ref={id:string;local:string;readable:boolean;declared:boolean;awaited:boolean;absence:FieldAbsence|null;baseline:{owned:boolean;field:SourceField;labels?:OptionLabels}};
type Receipt={binding:string;issue:string;type:string;baseline:Record<string,CustomFieldValue>|null};
type References={people:Record<string,string>;versions:Map<string,string>;groups:Map<string,string>;projects:Map<string,string>};
const choice=(d:CustomFieldDefinition)=>customFieldChoices.some(v=>v===d.kind);

function translated(field:CustomFieldDefinition,input:SourceFieldValue,refs:References) {
  if (input===null) return null;
  if (typeof input==='object' && 'text' in input) {
    if (field.renderer==='plain'||!input.document) return input.text;
    const {mediaIds,mentionIds}=documentReferences(input.document);
    return mediaIds.length||mentionIds.length?input.text:input.document;
  }
  const items=Array.isArray(input)?input:[input];
  const values=items.map(v=>{
    const id=typeof v==='object'?v.id:String(v),name=typeof v==='object'?v.name:String(v);
    switch (field.kind) {
      case 'user':case 'users':return Object.hasOwn(refs.people,id)?refs.people[id]:undefined;
      case 'group':case 'groups':return refs.groups.get(name);
      case 'version':case 'versions':return refs.versions.get(id);
      case 'project':return refs.projects.get(id);
      default:return typeof v==='object'?name:v;
    }
  });
  if (values.some(v=>v===undefined)) return undefined;
  if (field.kind==='textarea') return values.join(', ');
  return Array.isArray(input)?values:values[0];
}

export const writeFieldValues:NonNullable<EnvironmentWriter['issues']>=async(tx,actor,target,rows,store)=>{
  const places=await assigneePlaces(tx,actor.id,target,rows.filter(r=>r.issue.environment),store);
  await writeValues(tx,actor,target,rows,store,places);
  await places.report();
  await reportIssueGaps(tx,target,rows);
};

async function writeValues(tx:Transaction,actor:Actor,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore,places:AssigneePlaces) {
  const {client}=tx;
  await noteFieldAnswers(tx,target,rows);
  const {rows:fields}=await client.query<Ref>(`WITH declared AS MATERIALIZED (
      SELECT entry->>'id' AS remote,(entry->>'readable') IS DISTINCT FROM 'false' AS readable,entry?|array['unverified','unread'] AS untouched
      FROM peer_project_passes p CROSS JOIN jsonb_array_elements(p.environment->'fields') entry WHERE p.site_id=$1
    ), kept AS MATERIALIZED (SELECT p.environment->'openFields' AS fields FROM peer_project_passes p WHERE p.site_id=$1) SELECT remote_id AS id,local_id AS local,baseline,absence,
      coalesce(a.readable,false) AS readable,a.remote IS NOT NULL AS declared,$2 AND a.remote IS NULL AS awaited
    FROM peer_project_environment_refs r LEFT JOIN declared a ON a.remote=r.remote_id
    WHERE r.site_id=$1 AND r.kind='field' AND a.untouched IS NOT TRUE AND coalesce(absence,'missing') IN ('missing','answered')
      AND (a.remote IS NOT NULL OR NOT EXISTS(SELECT FROM kept WHERE fields='"all"' OR fields ? r.remote_id))`,[target.siteId,target.writeback?.mode!=='pairs']);
  const assignees=fields.find(f=>f.baseline.field.service==='assignees');
  const incoming=rows.filter(r=>r.issue.environment?.fields || assignees && r.issue.environment);
  if (!fields.length || !incoming.length) return;
  const fresh=new Set(incoming.filter(r=>r.fresh).map(r=>r.issueId));
  const edits=await store.access.can(actor,'issue.edit',{projectId:target.projectId,issueIds:incoming.filter(r=>!r.fresh).map(r=>r.issueId)},client,'write');
  const editable=new Set([...fresh,...edits]);
  const {rows:issues}=await client.query<Receipt>(`SELECT b.id AS binding,i.id AS issue,i.type_id AS type,v.baseline
    FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id LEFT JOIN peer_project_environment_values v ON v.binding_id=b.id AND v.kind='fields'
    WHERE b.site_id=$1 AND b.issue_id=ANY($2::uuid[]) ORDER BY i.id`,[target.siteId,[...editable]]);
  const receipts=new Map(issues.map(r=>[r.issue,r]));
  const {rows:existing}=await client.query<{issue:string;field:string;value:CustomFieldValue}>(`SELECT issue_id AS issue,field_id AS field,value
    FROM customfield_values WHERE issue_id=ANY($1::uuid[]) AND field_id=ANY($2::uuid[])`,[[...editable],fields.map(r=>r.local)]);
  const old=new Map(existing.map(r=>[r.issue+':'+r.field,r.value]));
  const transfers=await pendingFieldTransfers(client,fields.map(f=>f.local));
  const types=new Map<string,Map<string,CustomFieldDefinition>>();
  const screens=new Map<string,Awaited<ReturnType<typeof resolveIssueScreens>>>();
  for (const type of new Set(issues.map(i=>i.type))) {
    screens.set(type,await resolveIssueScreens(client,target.projectId,type));
    const applicable=await applicableFields(client,target.projectId,type,true);
    types.set(type,new Map(applicable.filter(f=>!f.pluginType && !transfers.has(f.id)).map(f=>[f.id,f])));
  }
  const {rows:versions}=await client.query<{remote_id:string;local_id:string}>(`SELECT remote_id,local_id FROM peer_project_environment_refs
    WHERE site_id=$1 AND kind='versions'`,[target.siteId]);
  const {rows:projects}=await client.query<{remote_project:string;project_id:string}>(`SELECT other.remote_project,s.project_id
    FROM peer_project_passes own JOIN peer_project_passes other USING(source_site_id)
    JOIN peer_sites s ON s.id=other.site_id WHERE own.site_id=$1`,[target.siteId]);
  const groupNames=new Set<string>();
  for (const {issue} of incoming) for (const f of fields) if (f.baseline.field.kind==='groups') {
    const input=issue.environment!.fields?.[f.id];
    for (const v of Array.isArray(input)?input:[input]) if (v && typeof v==='object' && 'name' in v) groupNames.add(v.name);
  }
  const groups=groupNames.size?(await client.query<{id:string;name:string}>('SELECT id,name FROM permission_groups WHERE name=ANY($1)',[[...groupNames]])).rows:[];
  const refs={people:target.mapping.people,versions:new Map(versions.map(r=>[r.remote_id,r.local_id])),groups:new Map(groups.map(r=>[r.name,r.id])),
    projects:new Map(projects.map(r=>[r.remote_project,r.project_id]))};
  const problems=incoming.filter(r=>!editable.has(r.issueId) && (r.issue.environment!.fields || r.issue.environment!.otherAssignees)).map(r=>({id:r.issue.id,reason:'unmapped'}));
  const changes:Parameters<typeof storeProjectFieldChanges>[1]=[];
  const saved:{binding:string;baseline:Record<string,CustomFieldValue>}[]=[];
  const optionsById=new Map<string,CustomFieldDefinition>();
  for (const ref of fields.filter(f=>(f.readable || !f.declared) && f.baseline.owned)) for (const [type,local] of types) {
    const d=local.get(ref.local);
    if (!d||!choice(d)) continue;
    const id=d.id+':'+(d.contextId??'');
    const known=optionsById.get(id);
    if (known) {d.options=known.options;d.contextId=known.contextId;continue;}
    const inputs=incoming.flatMap(r=>{
      const receipt=receipts.get(r.issueId);
      const v=r.issue.environment!.fields?.[ref.id];
      if (!receipt || v==null) return [];
      const effective=types.get(receipt.type)?.get(d.id);
      const screen=screens.get(receipt.type)?.[fresh.has(r.issueId)?'create':'edit'];
      return effective && effective.contextId===d.contextId && (!screen || screen.tabs.some(tab=>tab.fields.includes(d.id)))?[v]:[];
    });
    if (inputs.length) await expandOptions(tx,actor,target,store,d,inputs,ref.id,ref.baseline.labels??{});
    optionsById.set(id,d);
    local.set(ref.local,d);
    types.set(type,local);
  }
  const validated=new Map<string,CustomFieldValue>();
  const answered:ValueKey[]=[],unanswered:ValueKey[]=[];
  for (const row of incoming) {
    const {issueId,issue}=row;
    const receipt=receipts.get(issueId);
    if (!receipt) continue;
    const baseline={...receipt.baseline};
    const values=issue.environment!.fields,unread=new Set(issue.environment!.unread);
    for (const ref of fields) {
      if (ref!==assignees && !values) continue;
      const key={issueId,fieldId:ref.local};
      if (ref.awaited && !bringsField(row,ref.id)) {
        // Other issues still bring this field, so this one may simply be empty. Before that nobody can tell.
        if (ref.absence==='answered') answered.push(key);
        else if (fresh.has(issueId)) unanswered.push(key);
        continue;
      }
      if (unread.has(ref.id)) continue;
      const input=ref===assignees?places.value(row):values && Object.hasOwn(values,ref.id)?values[ref.id]:undefined;
      const field=types.get(receipt.type)?.get(ref.local);
      if (!field) continue;
      const screen=screens.get(receipt.type)?.[fresh.has(issueId)?'create':'edit'];
      if (screen && !screen.tabs.some(tab=>tab.fields.includes(field.id))) {
        if (ref!==assignees) problems.push({id:issue.id,reason:'unmapped'});
        continue;
      }
      const has=Object.hasOwn(baseline,field.id);
      if (!has && input===undefined) {
        if (ref===assignees) places.placed(row);
        if (ref.readable) answered.push(key);
        else if (fresh.has(issueId)) unanswered.push(key);
        continue;
      }
      const previous=old.get(issueId+':'+field.id)??null;
      // A local edit, including clearing a formerly populated field, wins until reconciliation.
      if ((has || previous!==null) && canonicalJson(previous)!==canonicalJson(baseline[field.id]??null)) {
        problems.push({id:issue.id,reason:'conflict'});
        if (ref===assignees) places.settled(row);
        continue;
      }
      // A field missing from the catalogue is still there when the issue gives its value.
      const shown=ref.readable || !ref.declared && input!==undefined;
      const raw=shown?input??null:null;
      const candidate=choice(field)?optionValue(field,raw,target.projectId,ref.baseline.owned):translated(field,raw,refs);
      if (candidate===undefined || candidate===null && (field.required || screen?.required.includes(field.id))) {problems.push({id:issue.id,reason:'unmapped'});continue;}
      const same=canonicalJson([field.id,field.contextId??null,candidate,previous]);
      let value=validated.get(same);
      if (value===undefined) {
        try {
          value=await validatedValue(field,candidate,target.projectId,client,store.access,actor,false,previous,false);
        } catch (e) {
          if (!(e instanceof ApiError)||e.getStatus()>=500) throw e;
          problems.push({id:issue.id,reason:'unmapped'});continue;
        }
        validated.set(same,value);
      }
      if (canonicalJson(value)!==canonicalJson(previous)) changes.push({issueId,field,previous,value});
      baseline[field.id]=value;
      if (shown) answered.push(key);
      else if (previous!==null || fresh.has(issueId)) unanswered.push(key);
      if (ref===assignees && ref.readable) places.placed(row);
    }
    if (Object.keys(baseline).length && canonicalJson(baseline)!==canonicalJson(receipt.baseline)) saved.push({binding:receipt.binding,baseline});
  }
  if (changes.length) {
    await requireLiveMutationToken(client,actor,target.projectId);
    await storeProjectFieldChanges(client,changes);
  }
  await noteKnownValues(client,answered);
  await noteUnknownValues(client,unanswered);
  if (saved.length) await client.query(`INSERT INTO peer_project_environment_values(binding_id,kind,baseline)
    SELECT binding,'fields',baseline FROM jsonb_to_recordset($1::jsonb) r(binding uuid,baseline jsonb)
    ON CONFLICT(binding_id,kind) DO UPDATE SET baseline=excluded.baseline`,[JSON.stringify(saved)]);
  await reportProblems(tx,target.siteId,problems);
}
