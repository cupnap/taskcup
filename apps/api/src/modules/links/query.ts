import {backfillReady} from '../../core';
import {registerQueryField} from '../query';
import {remoteCountsBackfill} from './backfill';

// Until links.remote_counts completes, remote links that predate the stored counts are added from
// links_pending_counts. Wide searches share a set read, while selective searches
// look up only their own candidates.
const pendingJoin = 'LEFT JOIN links_pending_counts links_pending ON links_pending.issue_id=i.id';
const pendingKeyedJoin = `LEFT JOIN LATERAL (
  SELECT external,pages,designs FROM links_pending_counts WHERE issue_id=i.id LIMIT 1
) links_pending ON true`;

for (const [field, column, pending] of [
  ['externalLinkCount', 'external_link_count', 'external'],
  ['linkedPageCount', 'linked_page_count', 'pages'],
  ['design[totalCount]', 'linked_design_count', 'designs'],
] as const) {
  registerQueryField(field, {
    kind: 'number', nonNullSort: true, countPageMatches: true,
    get expression() {
      return backfillReady(remoteCountsBackfill) ? 'i.' + column : `(i.${column}+coalesce(links_pending.${pending},0))`;
    },
    get join() { return backfillReady(remoteCountsBackfill) ? undefined : pendingJoin; },
    get keyedJoin() { return backfillReady(remoteCountsBackfill) ? undefined : pendingKeyedJoin; },
    get projectIndexOrder() { return backfillReady(remoteCountsBackfill); },
    operators: ['=', '!=', 'IN', 'NOT IN', '>', '>=', '<', '<='],
  });
}
