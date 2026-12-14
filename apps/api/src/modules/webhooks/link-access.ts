export const isLinkEvent = (event: string) => event === 'issue.link.added' || event === 'issue.link.deleted';

export function visibleLinkTarget(visible: string, targets: string, issueId: string, allowDeleted = 'true') {
  return `EXISTS (
    SELECT FROM jsonb_array_elements(${targets}) target(item)
    CROSS JOIN LATERAL jsonb_array_elements_text(target.item->'relatedIssueIds') peer(id)
    JOIN (${visible}) related ON related.id=peer.id::uuid
    WHERE (target.item->>'issueId')::uuid=${issueId}
      AND (related.deleted_at IS NULL OR ${allowDeleted})
  )`;
}
