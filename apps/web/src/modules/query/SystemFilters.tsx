import {Link} from 'react-router-dom';
import type {QuerySystemFilter} from '@taskcup/shared';
import {useText, type MessageKey} from '../../i18n';
import {Loading, Notice} from '../../ui/components';
import {useResource} from '../../ui/hooks';

export const systemFilterLabels = {
  'my-open': 'query.systemMyOpen',
  'reported-by-me': 'query.systemReported',
  all: 'query.systemAll',
  open: 'query.systemOpen',
  done: 'query.systemDone',
  'viewed-recently': 'query.systemViewed',
  'created-recently': 'query.systemCreated',
  'resolved-recently': 'query.systemResolved',
  'updated-recently': 'query.systemUpdated',
} as const satisfies Record<QuerySystemFilter['id'], MessageKey>;

export function SystemFilters({close}: {close: () => void}) {
  const {t} = useText();
  const result = useResource<{items: QuerySystemFilter[]}>('/query/system-filters');
  return <>
    <Notice error={result.error} />
    {!result.data && !result.error && <Loading />}
    <ul className="query-system-filters">
      {result.data?.items.map(({id, q}) => (
        <li key={id}>
          <Link to={'/search?' + new URLSearchParams({q, system: id})} onClick={close}>{t(systemFilterLabels[id])}</Link>
        </li>
      ))}
    </ul>
  </>;
}
