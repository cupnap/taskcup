import {useId} from 'react';
import {queryColumnsParam, type QueryExportPolicy, type QuerySavedFilter} from '@taskcup/shared';
import {Link} from 'react-router-dom';
import {useText} from '../../i18n';
import {useProjectEvents} from '../../realtime';
import {Notice} from '../../ui/components';
import {useResource} from '../../ui/hooks';
import {SearchExportActions} from '../export/SearchExportActions';
import {useSession} from '../../session';
import {spreadsheetPath} from '../links/paths';

export function ExportLink({q, columns, filterId, projectId, filter, enableSpreadsheet, ready = true}: {
  q: string; columns: string; filterId?: string; projectId?: string; filter?: QuerySavedFilter;
  enableSpreadsheet?: boolean; ready?: boolean;
}) {
  const noteId = useId();
  const {locale,t} = useText();
  const {user} = useSession();
  const selectedFilterId = filter?.id ?? filterId;
  const params = new URLSearchParams({q, ...(selectedFilterId && {filterId: selectedFilterId})});
  const policy = useResource<QueryExportPolicy>(ready ? '/query/export-policy?' + params : null, undefined, Number(ready));
  useProjectEvents(projectId, event => {
    if (event.type === 'policies.classification.changed') policy.refresh();
  }, policy.refresh);
  if (policy.error) return <Notice error={policy.error} />;
  if (policy.data?.scope === 'blocked') return <span className="query-export-note">{t('query.exportBlocked')}</span>;
  params.set('columns', columns);
  const equivalentFilter = filter?.q === q ? filter : undefined;
  const scopedFilter = filter?.share.kind === 'public' && filter.share.id;
  const spreadsheet = enableSpreadsheet && (!scopedFilter || equivalentFilter);
  const parsedColumns = queryColumnsParam.safeParse(columns);
  params.set('locale', locale);
  return (
    <div className={policy.data ? 'query-export' : undefined} hidden={!policy.data}>
      <SearchExportActions key={params.toString()} query={params} available={!!policy.data}
        describedBy={policy.data?.scope === 'partial' ? noteId : undefined} />
      {policy.data && spreadsheet && user?.actions?.includes('links.feeds.manage') && parsedColumns.success && <Link className="btn" to={spreadsheetPath}
        state={{...(equivalentFilter ? {filterId: equivalentFilter.id} : {q}), columns: parsedColumns.data}}
        aria-describedby={policy.data.scope === 'partial' ? noteId : undefined}>{t('links.sheetsMenu')}</Link>}
      {policy.data?.scope === 'partial' && <span id={noteId} className="query-export-note">{t('query.exportPartial')}</span>}
    </div>
  );
}
