import type {Actor,ProjectSyncMapping} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService,Transaction} from '../../core';
import type {ProjectDestination} from './project-batch';
import type {SourcePerson,SourceValue} from './project-source';

type Account=SourceValue & {email:string|null};

// Accounts a source person may be matched with; with `emails`, only those that have one of them.
export async function selectablePeople(client:PoolClient,access:AccessService,actor:Actor,projectId:string,emails?:string[]) {
  const members=access.draftIssuePeople({projectId,authorId:actor.id}),viewer=members.values.length+1;
  const {rows}=await client.query<Account>(`SELECT u.id,u.name,directory_visible_email(u,p,$${viewer}) AS email
    FROM (${members.sql}) allowed JOIN users u ON u.id=allowed.id CROSS JOIN directory_policy p
    WHERE u.active AND NOT u.service_account ${emails?`AND u.email=ANY($${viewer+1})`:''} ORDER BY u.name,u.id LIMIT 10000`,
  [...members.values,actor.id,...emails?[emails]:[]]);
  return rows;
}

export const sameAddress=(left?:string|null,right?:string|null)=>Boolean(left) && left!.toLowerCase()===right?.toLowerCase();

// The preview may show only a part of the people, so the transfer matches the others itself, by the same rule and with the
// people of the project it writes to, as the settings do. People the user left external are not touched. Settings saved
// by a release before this one, which has no list of them, match nobody.
export async function matchPeople(tx:Transaction,access:AccessService,actor:Actor,target:ProjectDestination,people:Iterable<SourcePerson|null|undefined>) {
  const {mapping,siteId,projectId}=target;
  if (!target.matchPeople || !mapping.externalPeople) return;
  const external=new Set(mapping.externalPeople);
  const unknown=new Map([...people].flatMap(person=>person?.email && !Object.hasOwn(mapping.people,person.id) && !external.has(person.id)?
    [[person.id,person.email] as const]:[]));
  if (!unknown.size) return;
  const accounts=await selectablePeople(tx.client,access,actor,projectId,[...unknown.values()].map(email=>email.toLowerCase()));
  const matched=Object.fromEntries([...unknown].flatMap(([id,email])=>{
    const account=accounts.find(row=>sameAddress(row.email,email));
    return account?[[id,account.id]]:[];
  }));
  if (!Object.keys(matched).length) return;
  Object.assign(mapping.people,matched);
  await tx.client.query("UPDATE peer_project_passes SET mapping=jsonb_set(mapping,'{people}',(mapping->'people')||$2::jsonb) WHERE site_id=$1",
    [siteId,JSON.stringify(matched)]);
}

// A person once left external stays so until the user chooses an account. The list is kept even when empty: a replica of the
// release before, saving the settings during an upgrade, leaves it out.
export function rememberExternal({externalPeople=[],...mapping}:ProjectSyncMapping,before:readonly string[]=[]):ProjectSyncMapping {
  return {...mapping,externalPeople:[...new Set([...before,...externalPeople])].filter(id=>!Object.hasOwn(mapping.people,id))};
}

// What the transferred issues use, for the settings: the preview may not reach it.
export async function savedChoices(client:PoolClient,siteId:string) {
  const values=async<T extends SourceValue>(columns:string[])=>(await client.query<{value:T}>(`SELECT DISTINCT value
    FROM peer_project_issue_versions v JOIN peer_sync_bindings b ON b.id=v.binding_id CROSS JOIN LATERAL unnest(ARRAY[${columns.map(name=>'v.'+name).join(',')}]) value
    WHERE b.site_id=$1 AND jsonb_typeof(value)='object' LIMIT 10000`,[siteId])).rows.map(row=>row.value);
  return {people:await values<SourcePerson>(['source_author','source_creator','source_assignee']),priorities:await values(['source_priority'])};
}
export type SavedChoices=Awaited<ReturnType<typeof savedChoices>>;
