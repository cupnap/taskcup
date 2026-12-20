import {canonicalJson,type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {otherReleaseWorks} from '../../core/cluster-heartbeat';
import {brought,withMissing,type SourceDefinitions} from './project-environment-definitions';
import type {EnvironmentIssue,SourceEnvironment,SourceFieldValue} from './project-environment';
import {readAgain} from './project-environment-absence';
import {changesUnchangedIssues,leadOf} from './project-environment-continuity';
import type {ProjectWrite} from './project-events';
import type {ProjectScanCheckpoint,UnsettledChanges} from './project-snapshot';
import type {ProjectSource,SourceIssuePage,SourceProject} from './project-source';
import {pauseLeft} from './providers/source-pause';

type Pass={siteId:string;project:SourceProject;environment:SourceEnvironment|null;checkpoint:ProjectScanCheckpoint};
type Commit=(apply:(tx:ProjectWrite,actor:Actor)=>Promise<void>)=>Promise<void>;

// A page of changes is stored before the next request: whatever the source answers to that one, the page is kept. The catalogue and
// the comments of the changed issues follow, after a wait if the source asked for one. A source kept in pairs is merged field by field
// by the pair reconciler and receives the catalogue and the page together.
export function unsettledChanges(source:ProjectSource,checkpoint:ProjectScanCheckpoint,page:SourceIssuePage,refresh:boolean):UnsettledChanges|undefined {
  if (source.capabilities.writeBack==='pairs' || !page.items.length && !pauseLeft()) return;
  return {issues:page.items.map(issue=>issue.id),...refresh && source.environment && !checkpoint.refreshed && {since:checkpoint.watermark,
    ...page.definitions&&{definitions:JSON.stringify(page.definitions)}}};
}

// A field may have been closed since the catalogue was read, so its values wait for the next one. The text of JSON keeps characters
// that jsonb has no place for.
const heldFields=(rows:EnvironmentIssue[])=>rows.length?JSON.stringify(rows.map(({issue:{description:_description,...issue},...row})=>({...row,issue}))):undefined;

// A replica of an earlier release rewrites the checkpoint without what waits in it, so nothing waits while one works.
export async function holdFields(client:Pick<PoolClient,'query'>,unsettled:UnsettledChanges|undefined,write:(held?:EnvironmentIssue[])=>Promise<number>) {
  if (unsettled?.since===undefined || await otherReleaseWorks(client)) return write();
  const held:EnvironmentIssue[]=[],count=await write(held);
  unsettled.fields=heldFields(held);
  return count;
}

function withFields({issue,...row}:EnvironmentIssue,change:(fields:[string,SourceFieldValue][])=>[string,SourceFieldValue][]):EnvironmentIssue {
  const {environment}=issue;
  return {...row,issue:environment?.fields?{...issue,environment:{...environment,fields:Object.fromEntries(change(Object.entries(environment.fields)))}}:issue};
}

// The values that waited name their fields and options by id. An option takes the name it has in the new catalogue.
function renamedOptions(rows:EnvironmentIssue[],env:SourceEnvironment|undefined) {
  const names=new Map(env?.fields?.flatMap(field=>field.options?.length?[[field.id,new Map(field.options.map(option=>[option.id,option.name]))] as const]:[]));
  if (!names.size) return rows;
  const renamed=(field:string,value:SourceFieldValue):SourceFieldValue=>{
    const known=names.get(field);
    if (!known) return value;
    const one=<T,>(item:T):T=>item && typeof item==='object' && 'id' in item && known.has(item.id as string)?{...item,name:known.get(item.id as string)}:item;
    return Array.isArray(value)?value.map(one):one(value);
  };
  return rows.map(row=>withFields(row,fields=>fields.map(([field,value])=>[field,renamed(field,value)])));
}

// A value read before its field left the list does not show that the field is still open: only a later reading of the issue does.
const goneSince=(before:SourceEnvironment|null,{fields=[]}:SourceEnvironment)=>
  (before?.fields??[]).map(field=>field.id).filter(id=>!fields.some(field=>field.id===id));

// Sprints that come from a field are known only while the source shows that very field.
function withoutSprints({issue,...row}:EnvironmentIssue):EnvironmentIssue {
  if (!issue.environment) return {...row,issue};
  const {sprints:_sprints,sprintDefinitions:_definitions,sprintMemberships:_memberships,...environment}=issue.environment;
  return {...row,issue:{...issue,environment}};
}
function sprintsShown(before:SourceEnvironment|null,env:SourceEnvironment) {
  const lead=before && leadOf(before),now=leadOf(env);
  return !lead || now?.id===lead.id && now.readable!==false && !now.unread;
}

// A value that is not written because its field is gone or closed stays unknown.
function writable(rows:EnvironmentIssue[],gone:readonly string[],before:SourceEnvironment|null,env:SourceEnvironment) {
  const lost=new Set([...gone,...(env.fields??[]).filter(field=>field.readable===false).map(field=>field.id)]),shown=sprintsShown(before,env);
  if (!lost.size && shown) return rows;
  return rows.map(row=>withFields(shown?row:withoutSprints(row),fields=>fields.filter(([id])=>!gone.includes(id))))
    .map(row=>({...row,...row.waiting&&{waiting:row.waiting.filter(id=>!lost.has(id))}}));
}

// Reads the catalogue the stored page was written without, and writes the field values that waited for it. When the catalogue changed,
// the same changes are read once more for what it added; a source that does not list an issue twice loses nothing by that, and one
// whose issues bring their definitions needs it only for a field that left the list.
// Missing: a field left out of the previous list, and only a reading of the whole list tells whether it is back.
// Returns whether the turn goes on with the comments.
export async function settleCatalogue(pass:Pass & {missing:boolean},source:ProjectSource,{issues,since,fields,definitions}:UnsettledChanges,commit:Commit,
  write:{read:(refreshed:boolean)=>Promise<SourceEnvironment|undefined>;answers:(tx:ProjectWrite,rows:EnvironmentIssue[])=>Promise<void>;
    catalogue:(tx:ProjectWrite,actor:Actor,env:SourceEnvironment)=>Promise<void>;unchanged:(tx:ProjectWrite,env:SourceEnvironment)=>Promise<void>;fields:(tx:ProjectWrite,actor:Actor,rows:EnvironmentIssue[])=>Promise<void>}) {
  const {unsettled:_settled,...checkpoint}=pass.checkpoint;
  const refreshed=!issues.length && Boolean(pass.environment) && !pass.missing && Boolean(source.refreshEnvironmentOnEmptyDelta);
  const read=await write.read(refreshed);
  const env=read && withMissing(read,brought(read,definitions?JSON.parse(definitions) as SourceDefinitions:undefined));
  const gone=env?goneSince(pass.environment,env):[];
  const changed=Boolean(env) && canonicalJson(env)!==canonicalJson(pass.environment);
  const again=changed && issues.length>0 && (!source.capabilities.issueDefinitions || gone.length>0),goesOn=!again && !pauseLeft();
  const held=fields?JSON.parse(fields) as EnvironmentIssue[]:[],rows=env?writable(held,gone,pass.environment,env):held;
  await commit(async(tx,actor)=>{
    // The values this very reading brought speak before the list does.
    await write.answers(tx,rows);
    if (env && changed) await write.catalogue(tx,actor,env);
    else if (env && !refreshed) await write.unchanged(tx,env);
    if (env && changesUnchangedIssues(pass.environment,env)) await readAgain(tx,pass.siteId);
    if (rows.length) await write.fields(tx,actor,renamedOptions(rows,env));
    const next:ProjectScanCheckpoint=again?{...checkpoint,page:null,watermark:since??null,refreshed:true}:{...checkpoint,unsettled:{issues}};
    await tx.client.query(`UPDATE peer_project_passes SET checkpoint=$2,failures=0,last_problem=NULL,ready_at=clock_timestamp(),
      lease=CASE WHEN $3 THEN lease END,lease_until=CASE WHEN $3 THEN lease_until END WHERE site_id=$1`,[pass.siteId,next,goesOn]);
  });
  return goesOn;
}
