import {useSitePresentation} from '../admin-settings/presentation';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  queryFilterCreateSchema,
  queryFilterUpdateSchema,
  type QueryColumn,
  type QueryFilterPermission,
  type QuerySavedFilter,
  type QueryFilterShare,
} from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { useTask, usePages } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { IssueDialog, More } from '../issues/common';
import { FilterSharing } from './FilterSharing';
import { FilterSubscriptions, mySubscriptionsUrl } from './FilterSubscriptions';
import { SystemFilters } from './SystemFilters';
import {useNavigationState} from '../views/navigation-state';

export const filterLink = (id: string) => '/search/filters/' + encodeURIComponent(id);
export const filterPath = (id: string) => '/query/filters/' + encodeURIComponent(id);
export function FilterLibrary({ close }: { close: () => void }) {
  const { t } = useText();
  const {user} = useSession();
  const [system, setSystem] = useState(false);
  const filters = usePages<QuerySavedFilter>(system ? null : '/query/filters');
  return (
    <IssueDialog title={t('query.filters')} close={close}>
      {!user?.anonymous && (
        <div className="query-mode query-filter-modes" role="group" aria-label={t('query.filters')}>
          <button type="button" aria-pressed={!system} onClick={() => setSystem(false)}>{t('query.library')}</button>
          <button type="button" aria-pressed={system} onClick={() => setSystem(true)}>{t('query.systemFilters')}</button>
        </div>
      )}
      {system ? <SystemFilters close={close} /> : <>
      {user?.actions?.includes('query.subscriptions.read') && <Link className="btn query-library-subscriptions"
        to={mySubscriptionsUrl} onClick={close}><Icon name="mail" />{t('query.subscriptionMine')}</Link>}
      <Notice error={filters.error} />
      {!filters.loaded && !filters.error && <Loading />}
      {filters.loaded && !filters.items.length && <p className="query-muted">{t('query.none')}</p>}
      <ul className="query-library">
        {filters.items.map((f) => (
          <li key={f.id}>
            <Link to={filterLink(f.id)} onClick={close}>
              <Icon name="bookmark" />
              <span>
                <strong>{f.name}</strong>
                <small>{f.q || t('query.all')}</small>
              </span>
              {f.favorite && (
                <span aria-label={t('query.favorite')}>
                  <Icon name="bookmark" />
                </span>
              )}
            </Link>
          </li>
        ))}
      </ul>
      {filters.hasMore && <More busy={filters.busy} more={filters.more} />}
      </>}
    </IssueDialog>
  );
}
export function FilterForm({
  q,
  columns,
  filter,
  close,
  saved,
}: {
  q: string;
  columns: QueryColumn[];
  filter?: QuerySavedFilter;
  close: () => void;
  saved: () => void;
}) {
  const { t } = useText();
  const {user} = useSession();
  const nav = useNavigate();
  const [name, setName] = useState(filter?.name ?? '');
  const {settings} = useSitePresentation();
  const [kind, setKind] = useState<QueryFilterShare['kind']>(() => filter?.share.kind ?? (settings?.shareByDefault ? 'all' : 'private'));
  const [target, setTarget] = useState(filter && 'id' in filter.share ? filter.share.id ?? '' : '');
  const [grants, setGrants] = useState(filter?.permissions ?? []);
  const [confirm, setConfirm] = useState(false);
  const owner = !!filter && user?.id === filter.ownerId;
  const editSharing = filter ? filter.canManageSharing ?? owner : user?.actions?.includes('permission-directory.shared.create');
  const targetList = usePages<{ id: string; name: string }>(
    !editSharing ? null : kind === 'project' || kind === 'public' ? '/projects' : kind === 'group' ? '/query/groups' : null,
  );
  const task = useTask();
  const remove = () => {
    if (!filter || !owner) return;
    if (!confirm) {
      setConfirm(true);
      return;
    }
    void task.run(async () => {
      await command(filterPath(filter.id), 'DELETE');
      close();
      void nav('/search?' + new URLSearchParams({q, columns: columns.join(',')}));
    });
  };
  return (
    <IssueDialog title={t(filter ? 'query.edit' : 'query.save')} close={close}>
      <form
        className="stack query-save"
        onSubmit={(e) => {
          e.preventDefault();
          const share = kind === 'project' || kind === 'group' || kind === 'public' && target ? {kind, id: target} : {kind};
          const originalTarget = filter && 'id' in filter.share ? filter.share.id ?? '' : '';
          const sharing = editSharing && (!filter || filter.share.kind !== kind || originalTarget !== target) ? {share} : {};
          const permissions: {permissions?: QueryFilterPermission[]} =
            editSharing && (filter?.permissions ? grants !== filter.permissions : grants.length > 0) ? {permissions: grants} : {};
          void task.run(async () => {
            const body = {q, columns, name, ...sharing, ...permissions};
            const result = filter
              ? await send<QuerySavedFilter>(filterPath(filter.id), 'PATCH', queryFilterUpdateSchema, body)
              : await send<QuerySavedFilter>('/query/filters', 'POST', queryFilterCreateSchema, body);
            close();
            saved();
            void nav(filterLink(result.id));
          });
        }}
      >
        <Input
          label={t('query.name')}
          data-initial-focus
          required
          maxLength={120}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {editSharing && <><Field label={t('query.share')}>
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as typeof kind);
              setTarget('');
            }}
          >
            {(['private', 'project', 'group', 'all', 'public'] as const).map((k) => (
              <option key={k} value={k}>
                {t(k === 'all' ? 'query.allUsers' : `query.${k}`)}
              </option>
            ))}
          </select>
        </Field>
        {(kind === 'project' || kind === 'group' || kind === 'public') && (
          <>
            <Field label={t(kind==="public" ? "query.project" : `query.${kind}`)}>
              <select required={kind!=='public'} value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="">{t(kind==='public' ? 'query.all' : 'query.select')}</option>
                {target && !targetList.items.some((v) => v.id === target) && (
                  <option value={target}>{t('query.unavailableTarget')}</option>
                )}
                {targetList.items.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </Field>
            {targetList.hasMore && <More busy={targetList.busy} more={targetList.more} />}
            <Notice error={targetList.error} />
          </>
        )}
        <FilterSharing grants={grants} change={setGrants} />
        </>}
        <Notice error={task.error} />
        <div className="query-save-actions">
          {owner && (
            <button type="button" className="text-btn" disabled={task.busy} onClick={remove}>
              {t(confirm ? 'query.confirm' : 'query.remove')}
            </button>
          )}
          <button className="btn primary" disabled={task.busy}>
            {t('query.saveChanges')}
          </button>
        </div>
      </form>
    </IssueDialog>
  );
}

export function FilterFlags({ filter, refresh }: { filter: QuerySavedFilter; refresh: () => void }) {
  const { t } = useText();
  const {changed} = useNavigationState();
  const task = useTask();
  const [favorite, setFavorite] = useState(filter.favorite);
  return (
    <div className="query-flags">
      <label>
        <input
          type="checkbox"
          checked={favorite}
          disabled={task.busy}
          onChange={(e) => {
            const value = e.target.checked;
            setFavorite(value);
            void task.run(async () => {
              try {
                const result = await send<QuerySavedFilter>(
                  filterPath(filter.id), 'PATCH', queryFilterUpdateSchema, {favorite:value},
                );
                setFavorite(result.favorite);
                changed();
                refresh();
              } catch (error) {
                setFavorite(favorite);
                throw error;
              }
            });
          }}
        />
        {t('query.favorite')}
      </label>
      <FilterSubscriptions path={filterPath(filter.id)} refreshFilter={refresh} />
      <Notice error={task.error} />
    </div>
  );
}
