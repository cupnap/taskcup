import type {AccessService} from '../../core';
import {trackPermissionPeople} from '../../core/permission-reads';
import type {IssueConnection} from '../issues';

type ReaderTarget = {issueId: string; userIds: readonly string[]; requireVote?: boolean};
export const approvalReadBatchSize = 2_000;

// Keep each query's distinct people bounded and share their project grants
// across the issues in the portion.
export async function approvalIssueReaders(client: IssueConnection, access: AccessService, projectId: string,
  targets: ReaderTarget[], limit = approvalReadBatchSize) {
  const people = [...new Set(targets.flatMap(target => target.userIds))];
  const readers = new Map<string, Set<string>>();
  for (let offset=0; offset<people.length; offset+=limit) {
    const window = new Set(people.slice(offset,offset+limit));
    for (const action of [undefined,'workflow.approval.vote'] as const) {
      const batch = targets.flatMap(({issueId,userIds,requireVote}) => {
        if (!!requireVote !== !!action) return [];
        const users = userIds.filter(id => window.has(id));
        return users.length ? [{issueId,projectId,includeArchived:false,userIds:users}] : [];
      });
      for (const [issue, voters] of await access.readersOfIssues(batch,client,action)) {
        const current = readers.get(issue) ?? new Set<string>();
        for (const id of voters) current.add(id);
        readers.set(issue,current);
      }
    }
  }
  return readers;
}

export async function approvalReaders(client: IssueConnection, access: AccessService, projectId: string,
  targets: readonly {id: string; userIds: readonly string[]; requireVote?: boolean}[], limit = approvalReadBatchSize) {
  for (const {id, userIds} of targets) trackPermissionPeople(client, {projectId, issueId: id}, userIds);
  const ids = [...new Set(targets.flatMap(target => target.userIds))];
  const {rows: people} = ids.length ? await client.query<{id: string}>(`
    SELECT u.id FROM users u WHERE u.id=ANY($1::uuid[]) AND NOT u.service_account`, [ids]) : {rows: []};
  const admitted = new Set(people.map(person => person.id));
  return approvalIssueReaders(client,access,projectId,targets.map(({id,userIds,requireVote}) =>
    ({issueId:id,userIds:userIds.filter(person => admitted.has(person)),requireVote})),limit);
}
