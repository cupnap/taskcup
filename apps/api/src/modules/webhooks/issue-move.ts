export {visibleMoveSources, type MovedFrom} from '../../core/issue-event-projection';

const inactiveTargetsSql = (field: 'archived'|'deleted', targets: string, issue: string) => `EXISTS (
  SELECT FROM jsonb_array_elements(${targets}) target(item)
  WHERE (target.item->>'issueId')::uuid=${issue} AND target.item->'${field}'='true'::jsonb
)`;
export const archiveTargetsSql = (targets: string, issue: string) => inactiveTargetsSql('archived',targets,issue);
export const deletedTargetsSql = (targets: string, issue: string) => inactiveTargetsSql('deleted',targets,issue);

export function keyChange(value: unknown) {
  return value && typeof value === 'object' && 'key' in value && typeof value.key === 'string' ? value.key : null;
}
