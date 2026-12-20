import type {Transaction} from '../../core';
import type {EnvironmentIssue} from './project-environment';
import type {EnvironmentDestination} from './project-environment-write';
import type {SourcePerson} from './project-source';
import {otherAssigneesField} from './providers/source-assignees';
import {reportProblems} from './project-reports';
import type {PeerSyncStore} from './sync-store';

const reason='other-assignees';
const others=(row:EnvironmentIssue)=>row.issue.environment?.otherAssignees??[];

export type AssigneePlaces={value(row:EnvironmentIssue):SourcePerson[]|undefined;placed(row:EnvironmentIssue):void;settled(row:EnvironmentIssue):void;
  report():Promise<void>};

// People who could be assigned in the project fill the field. Everyone else stays in the report under the issue, by name.
export async function assigneePlaces(tx:Transaction,actorId:string,target:EnvironmentDestination,rows:EnvironmentIssue[],store:PeerSyncStore):Promise<AssigneePlaces> {
  const {people}=target.mapping;
  const localId=(person:SourcePerson)=>Object.hasOwn(people,person.id)?people[person.id]:undefined;
  const candidates=[...new Set(rows.flatMap(row=>others(row).flatMap(person=>localId(person)??[])))];
  const assignable=candidates.length?await store.access.can(candidates,'issue.assignable',{projectId:target.projectId},tx.client):new Set<string>();
  const eligible=await store.access.readableDraftAssignees(target.projectId,actorId,[...assignable],tx.client);
  const admitted=(person:SourcePerson)=>{
    const id=localId(person);
    return id && eligible?.has(id)?id:undefined;
  };
  const left=new Map(rows.filter(row=>others(row).length).map(row=>[row.issue.id,{row,names:others(row).map(person=>person.name)}]));
  if (target.mapping.fields?.[otherAssigneesField.id]==='skip') left.clear();
  return {
    value(row) {
      const main=row.issue.assignee && admitted(row.issue.assignee);
      const chosen=new Map(others(row).flatMap(person=>{
        const id=admitted(person);
        return id && id!==main?[[id,person] as const]:[];
      }));
      return chosen.size?[...chosen.values()]:undefined;
    },
    placed(row) {
      const names=others(row).filter(person=>!admitted(person)).map(person=>person.name);
      if (names.length) left.set(row.issue.id,{row,names}); else left.delete(row.issue.id);
    },
    settled(row) {left.delete(row.issue.id);},
    async report() {
      const cleared=rows.filter(row=>!left.has(row.issue.id)).map(row=>row.issue.id);
      if (cleared.length) await tx.client.query('DELETE FROM peer_project_reports WHERE site_id=$1 AND remote_id=ANY($2) AND reason=$3',
        [target.siteId,cleared,reason]);
      await reportProblems(tx,target.siteId,[...left.values()].map(({row:{issue},names})=>({id:issue.id,reason,values:names,issueId:issue.id,issueKey:issue.key})));
    },
  };
}
