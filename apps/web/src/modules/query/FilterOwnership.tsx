import {useState} from 'react';
import {queryFilterOwnerSchema, type QuerySavedFilter} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {useDelayed} from '../issues/api';
import {IssueDialog, More} from '../issues/common';
import {TargetPicker, type NamedTarget} from './FilterSharing';

type ManagedFilter = Pick<QuerySavedFilter, 'id' | 'name' | 'ownerId'> & {ownerName?: string};

export function FilterOwnership({filter, close, transferred}: {
  filter: ManagedFilter;
  close: () => void;
  transferred: () => void;
}) {
  const {t} = useText();
  const [recipient, setRecipient] = useState<NamedTarget>();
  const task = useTask();
  const allowed = recipient && recipient.id !== filter.ownerId;
  return (
    <IssueDialog title={t('query.transfer')} close={close}>
      <form className="stack" onSubmit={event => {
        event.preventDefault();
        if (!allowed) return;
        void task.run(async () => {
          await send<void>('/query/filters/' + filter.id + '/owner', 'PUT', queryFilterOwnerSchema, {ownerId: recipient.id});
          transferred();
        });
      }}>
        <p className="query-transfer-name">{filter.name}</p>
        <TargetPicker path="/query/filter-people" label={t('query.newOwner')} value={recipient} change={setRecipient} searchable initialFocus />
        <Notice error={task.error} />
        <div className="query-save-actions">
          <button type="button" className="btn" onClick={close}>{t('workspace.cancel')}</button>
          <button className="btn primary" disabled={!allowed || task.busy}>{t('query.transferSubmit')}</button>
        </div>
      </form>
    </IssueDialog>
  );
}

export function FilterAdministration() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('query.filters.admin') === true;
  const [search, setSearch] = useState('');
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<ManagedFilter>();
  const [transferred, setTransferred] = useState(false);
  const q = useDelayed(search.trim(), 160);
  const filters = usePages<ManagedFilter>(allowed ? '/query/admin-filters?' + new URLSearchParams({q}) : null, version);
  return (
    <section className="query-page">
      <Title title={t('query.filterAdmin')} />
      {!allowed ? <Notice error="FORBIDDEN" /> : <>
        <div className="query-admin-search">
          <Input label={t('query.findFilters')} type="search" maxLength={120} value={search}
            onChange={event => {setSearch(event.target.value); setTransferred(false);}} />
        </div>
        <Notice error={filters.error} />
        {transferred && <p role="status">{t('query.transferred')}</p>}
        {!filters.loaded && !filters.error && <Loading />}
        {filters.loaded && !filters.items.length && <p className="query-muted">{t(q ? 'query.noMatchingFilters' : 'query.none')}</p>}
        {filters.items.length > 0 && (
          <ul className="query-admin-filters">
            {filters.items.map(filter => (
              <li key={filter.id}>
                <span><strong>{filter.name}</strong>{filter.ownerName && <small>{t('query.currentOwner', {name: filter.ownerName})}</small>}</span>
                <button type="button" className="btn" onClick={() => {setSelected(filter); setTransferred(false);}}>
                  {t('query.transfer')}
                </button>
              </li>
            ))}
          </ul>
        )}
        {filters.hasMore && <More busy={filters.busy} more={filters.more} />}
        {selected && <FilterOwnership filter={selected} close={() => setSelected(undefined)} transferred={() => {
          setSelected(undefined);
          setVersion(value => value + 1);
          setTransferred(true);
        }} />}
      </>}
    </section>
  );
}
