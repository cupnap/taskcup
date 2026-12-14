import type {Actor, BulkCollectionChange, BulkOperation, IssuePatch} from '@taskcup/shared';
import type {Transaction} from '../../core';
import type {IssueActivity, Issues} from '../issues';
import type {BulkTarget} from './selection';

const extensionCollections = ['components','fixVersions','affectedVersions'] as const;

function changedValues(current: readonly string[], change: BulkCollectionChange) {
  switch (change.mode) {
    case 'add': return [...new Set([...current,...change.values])];
    case 'remove': {
      const removed = new Set(change.values);
      return current.filter(value => !removed.has(value));
    }
    case 'replace': return change.values;
    case 'clear': return [];
  }
}

function extensionIds(field: typeof extensionCollections[number], value: unknown) {
  if (!Array.isArray(value)) return [];
  return field === 'components' ? value.map((component: {id:string}) => component.id) : value as string[];
}

export async function applyBulkEdit(
  tx: Transaction, actor: Actor, target: BulkTarget, operation: Extract<BulkOperation,{kind:'edit'}>,
  issues: Issues, activity: IssueActivity,
) {
  const {fields,collections = {}} = operation;
  const {labels,watchers} = collections;
  const extensions = extensionCollections.filter(field => collections[field]);
  if (fields || labels || extensions.length) {
    const derive = fields?.description !== undefined || Boolean(labels) || extensions.length > 0;
    await issues.update(actor,target,fields ?? {},{
      omitDetails:true, lockPermissions:Boolean(watchers),
      resolveLockedFields:derive ? async (tx,issue) => {
        const derived: Pick<IssuePatch,'labels'|'extensions'|'descriptionVersion'> = {};
        if (fields?.description !== undefined) derived.descriptionVersion = issue.descriptionVersion;
        if (labels) derived.labels = changedValues(issue.labels,labels);
        if (extensions.length) {
          const read = new Set(extensions.filter(field => {
            const mode = collections[field]!.mode;
            return mode === 'add' || mode === 'remove';
          }));
          const current = await issues.readExtensionValues(tx,actor,issue,read);
          derived.extensions = Object.fromEntries(extensions.map(field =>
            [field,changedValues(extensionIds(field,current[field]),collections[field]!)],
          ));
        }
        return derived;
      } : undefined,
    });
  }
  if (watchers) await activity.changeWatchers(tx,actor,target,watchers);
}
