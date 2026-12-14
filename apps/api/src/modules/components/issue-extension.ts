import {componentIdsSchema, type Actor, type IssueSummary} from '@taskcup/shared';
import {registerIssueExtension, type IssueConnection} from '../issues';
import {componentAssigneeCandidates, componentBatchAssigneeCandidates, issueComponents, missingComponent, setIssueComponents, setNewIssueComponents} from './storage';

function presentComponents(issues: readonly IssueSummary[], _actor: Actor, client: IssueConnection) {
  return issueComponents(client, issues.map(({id}) => id));
}

registerIssueExtension({
  key: 'components',
  readAction: 'components.view',
  create: {
    schema: componentIdsSchema.describe('Active component IDs in this project. They can determine the automatic assignee.').optional(),
    async save({client}, issue, ids, actor, access) {
      if (!ids?.length) return;
      if (!await access.can(actor, 'components.view', {projectId: issue.projectId}, client, 'read'))
        throw missingComponent();
      await setIssueComponents(client, issue, ids);
    },
    assigneeCandidates: (tx, projectId, ids) => componentAssigneeCandidates(tx, projectId, ids ?? []),
    batchAssigneeCandidates:componentBatchAssigneeCandidates,
    async saveBatch({client},projectId,items,actor,access) {
      if (!items.some(({value}) => value?.length)) return;
      if (!await access.can(actor,'components.view',{projectId},client,'read')) throw missingComponent();
      await setNewIssueComponents(client,projectId,items);
    },
  },
  update: {
    schema: componentIdsSchema.describe('Replacement component IDs. Keep any archived components already linked to this issue.'),
    projectConfiguration: true,
    async save({client}, issue, ids, actor, _context, access) {
      if (!await access.can(actor, 'components.view', {projectId: issue.projectId}, client, 'read'))
        throw missingComponent();
      return setIssueComponents(client, issue, ids);
    },
  },
  history: {
    labelKey: 'components.field',
    format: values => values.map(value => Array.isArray(value) ? value.join(', ') || null : null),
  },
  present: presentComponents,
  listGroups: presentComponents,
});
