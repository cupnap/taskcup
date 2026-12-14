import { useState, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { actions, actionRules } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import {
  adminPath,
  defaultScheme,
  PrincipalEditor,
  Tokens,
  useActionLabel,
  usePrincipalLabel,
  type Scheme,
} from './controls';

export function AdminLayout({ children }: { children: ReactNode }) {
  const { t } = useText();
  const { user } = useSession();
  if (!user?.actions?.includes('permissions.admin')) return <Notice error="FORBIDDEN" />;
  return (
    <section className="perm-page">
      <Title title={t('permissions.title')} />
      <nav className="tabs" aria-label={t('permissions.title')}>
        <NavLink end to="/admin/permissions">
          <Icon name="layers" />
          {t('permissions.schemes')}
        </NavLink>
        <NavLink to="/admin/permissions/directory">
          <Icon name="users" />
          {t('permissions.directory')}
        </NavLink>
      </nav>
      {children}
    </section>
  );
}
export function Schemes() {
  return (
    <AdminLayout>
      <SchemeCatalog />
    </AdminLayout>
  );
}
function SchemeCatalog() {
  const { t } = useText();
  const [version, refresh] = useState(0),
    [selected, select] = useState(''),
    [name, setName] = useState('');
  const [saved, setSaved] = useState<Scheme>();
  const task = useTask();
  const catalog = usePages<Scheme>('/permissions/schemes', version);
  const items =
    saved && !catalog.items.some((item) => item.id === saved.id)
      ? [...catalog.items, saved]
      : catalog.items;
  const scheme =
    items.find((s) => s.id === selected) ?? items.find((s) => s.id === defaultScheme) ?? items[0];
  return (
    <>
      <div className="perm-bar">
        <Field label={t('permissions.scheme')}>
          <select value={scheme?.id ?? ''} onChange={(e) => select(e.target.value)}>
            {items.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        {catalog.hasMore && (
          <button className="text-btn" onClick={catalog.more}>
            {t('workspace.more')}
          </button>
        )}
        <form
          className="perm-copy"
          onSubmit={(e) => {
            e.preventDefault();
            if (scheme)
              void task.run(async () => {
                const copy = await command<Scheme>('/permissions/schemes', 'POST', {
                  sourceId: scheme.id,
                  name,
                });
                setSaved(copy);
                select(copy.id);
                setName('');
                refresh((n) => n + 1);
              }, 'workspace.saved');
          }}
        >
          <Input
            required
            maxLength={120}
            label={t('permissions.copyName')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button className="btn" disabled={task.busy || !name.trim() || !scheme}>
            <Icon name="copy" />
            {t('permissions.copy')}
          </button>
        </form>
      </div>
      <Notice error={catalog.error} />
      <Notice {...task} />
      {scheme ? (
        <Matrix
          key={scheme.id + '/' + scheme.version}
          scheme={scheme}
          editable
          directory={adminPath}
          reload={() => {
            setSaved(undefined);
            refresh((v) => v + 1);
          }}
        />
      ) : (
        !catalog.error && <Loading />
      )}
    </>
  );
}
export function Matrix({
  scheme,
  editable = false,
  directory,
  reload,
}: {
  scheme: Scheme;
  editable?: boolean;
  directory: string;
  reload?: () => void;
}) {
  const { t } = useText(),
    label = usePrincipalLabel(directory),
    actionLabel = useActionLabel();
  const [query, filter] = useState(''),
    [editing, edit] = useState(''),
    [grants, change] = useState<string[]>([]);
  const [global, setGlobal] = useState(false);
  const task = useTask();
  const entries = actions.filter(
    (a) =>
      actionRules[a].scope === (global ? 'global' : 'project') &&
      actionRules[a].configurable !== false &&
      (a + ' ' + actionLabel(a)).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <section className="perm-matrix">
      <div className="perm-section-head">
        <h2>{t('permissions.matrix')}</h2>
        <Input
          type="search"
          value={query}
          onChange={(e) => filter(e.target.value)}
          label={t('permissions.pair', {
            first: t('permissions.search'),
            second: t('permissions.action'),
          })}
        />
      </div>
      <div className="perm-switch">
        <button type="button" aria-pressed={!global} onClick={() => setGlobal(false)}>
          {t('permissions.tab')}
        </button>
        <button type="button" aria-pressed={global} onClick={() => setGlobal(true)}>
          {t('permissions.system')}
        </button>
      </div>
      <div className="table-scroll">
        <table className="perm-table">
          <thead>
            <tr>
              <th>{t('permissions.action')}</th>
              <th>{t('permissions.grantees')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((a) => {
              const rule = actionRules[a];
              const tokens = global
                ? [
                    ...(rule.authenticated ? ['authenticated'] : []),
                    ...(rule.sysadmin ? ['sysadmin'] : []),
                  ]
                : (scheme.rules[a] ?? []);
              return (
                <tr key={a}>
                  <th scope="row">
                    {actionLabel(a)}
                    <code dir="ltr">{a}</code>
                  </th>
                  <td>
                    {editing === a && !global ? (
                      <>
                        <PrincipalEditor
                          values={grants}
                          change={change}
                          label={label}
                          directory={directory}
                        />
                        <div className="perm-actions">
                          <button
                            className="btn primary"
                            disabled={task.busy}
                            onClick={() =>
                              void task.run(async () => {
                                await command('/permissions/schemes/' + scheme.id, 'PATCH', {
                                  version: scheme.version,
                                  rules: { [a]: grants },
                                });
                                edit('');
                                reload?.();
                              }, 'workspace.saved')
                            }
                          >
                            {t('workspace.save')}
                          </button>
                          <button className="btn" onClick={() => edit('')}>
                            {t('workspace.cancel')}
                          </button>
                        </div>
                        {task.error === 'CONFLICT' && (
                          <p role="alert">
                            {t('permissions.conflict')}{' '}
                            <button className="text-btn" onClick={reload}>
                              {t('permissions.reload')}
                            </button>
                          </p>
                        )}
                        {task.error !== 'CONFLICT' && <Notice error={task.error} />}
                      </>
                    ) : (
                      <div className="perm-cell">
                        <Tokens values={tokens} label={label} />
                        {global && rule.authenticatedWhen && (
                          <small>
                            {t('permissions.conditionalAll', { flag: rule.authenticatedWhen })}
                          </small>
                        )}
                        {editable && !global && (
                          <button
                            className="text-btn"
                            aria-label={t('permissions.pair', {
                              first: t('permissions.edit'),
                              second: actionLabel(a),
                            })}
                            onClick={() => {
                              edit(a);
                              change(tokens);
                            }}
                          >
                            {t('permissions.edit')}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!entries.length && <p>{t('permissions.noResults')}</p>}
    </section>
  );
}
