import { useState } from 'react';
import type { Action, DirectoryEntry, PermissionScheme } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Icon } from '../../ui/icon';
import { Field, Input, Notice } from '../../ui/components';
import { usePages } from '../../ui/hooks';

export type Named = DirectoryEntry;
export type Scheme = PermissionScheme;
export const defaultScheme = '00000000-0000-4000-8000-000000000001';
export const adminPath = '/permissions/directory';

const actionNames: Partial<Record<Action, MessageKey>> = {
  'project.view': 'permissions.viewProject',
  'project.update': 'permissions.editProject',
  'project.restore': 'projects.unarchive',
  'project.settings.view': 'permissions.viewSettings',
  'project.members.view': 'permissions.viewMembers',
  'project.members.manage': 'permissions.manageMembers',
  'issue.view': 'permissions.viewIssues',
  'issue.create': 'permissions.createIssues',
  'issue.edit': 'permissions.editIssues',
  'issue.delete': 'permissions.deleteIssues',
  'issue.assignable': 'permissions.assignable',
  'issue.assign': 'permissions.assignIssues',
  'issue.transition': 'permissions.moveIssues',
  'issue.comment': 'permissions.commentIssues',
  'issue.attach': 'permissions.attachIssues',
  'comment.edit.own': 'permissions.ownComments',
  'comment.edit.any': 'permissions.anyComments',
  'link.manage': 'permissions.manageLinks',
  'permissions.manage': 'permissions.manageRights',
  'permissions.security': 'permissions.security',
  'tokens.accounts': 'integrations.accountAction',
  'tokens.admin': 'integrations.tokenAdminAction',
  'tokens.self': 'integrations.ownTokenAction',
  'audit.view': 'integrations.auditAction',
  'account.self': 'permissions.account',
  'admin.users.manage': 'permissions.manageUsers',
  'project.create': 'permissions.createProject',
  'project.list': 'permissions.listProjects',
  'project.settings.list': 'permissions.listSettings',
  'permissions.admin': 'permissions.systemAdmin',
  'board.view': 'permissions.viewBoards',
  'board.read': 'permissions.readSharedBoards',
  'board.configure': 'permissions.configureBoards',
  'board.order': 'permissions.orderBoardIssues',
  'board.configureSystem': 'permissions.systemBoardSettings',
  'sprint.configure': 'permissions.configureSprints',
  'board.manage': 'permissions.manageBoards',
  'board.rank': 'permissions.rankIssues',
  'sprint.manage': 'permissions.manageSprints',
  'workflow.manage': 'permissions.manageWorkflow',
  'customfields.manage': 'permissions.manageFields',
  'customfields.global': 'permissions.globalFields',
  'notification.manage': 'permissions.manageNotifications',
  'notification.admin': 'permissions.adminNotifications',
  'notification.use': 'permissions.useNotifications',
  'dashboard.view': 'permissions.viewDashboards',
  'dashboard.manage': 'permissions.manageDashboards',
  'dashboard.system.manage': 'permissions.manageSystemDashboard',
  'query.search': 'permissions.searchIssues',
  'report.view': 'permissions.viewReports',
};
export function useActionLabel() {
  const { t, actionText } = useText();
  return (action: string) => {
    const key = actionNames[action as Action] as MessageKey | undefined;
    return key ? t(key) : actionText(action) ?? action;
  };
}
export type Kind = 'role' | 'group' | 'user';
export const paths = { role: 'roles', group: 'groups', user: 'users' } as const;
const special: Record<string, MessageKey> = {
  assignee: 'permissions.assignee',
  author: 'permissions.author',
  anyone: 'permissions.anyone',
  authenticated: 'permissions.authenticated',
  sysadmin: 'permissions.sysadmin',
  'role:admin': 'permissions.defaultAdmin',
  'role:member': 'permissions.defaultMember',
  'role:viewer': 'permissions.defaultViewer',
};
export function usePrincipalLabel(directory: string) {
  const { t } = useText();
  const roles = usePages<Named>(directory + '/roles'),
    groups = usePages<Named>(directory + '/groups'),
    users = usePages<Named>(directory + '/users');
  const directoryItems = { role: roles, group: groups, user: users };
  return (token: string) => {
    if (special[token]) return t(special[token]);
    const [kind, id] = token.split(':');
    if (kind !== 'role' && kind !== 'group' && kind !== 'user') return token;
    return (
      directoryItems[kind].items.find((item) => item.id === id)?.name ??
      t(('permissions.' + kind) as MessageKey) + ' · ' + id
    );
  };
}

export function PickEntry({
  path,
  label,
  value,
  onChange,
  initial,
}: {
  path: string;
  label: string;
  value: string;
  onChange: (item: Named) => void;
  initial?: Named;
}) {
  const { t } = useText();
  const [query, setQuery] = useState('');
  const list = usePages<Named>(path + (query ? '?' + new URLSearchParams({ q: query }) : ''));
  const current = initial?.id === value && !list.items.some((i) => i.id === value) ? [initial] : [];
  const options = [...current, ...list.items];
  return (
    <div className="perm-picker">
      <Input
        label={t('permissions.pair', { first: t('permissions.search'), second: label })}
        value={query}
        type="search"
        maxLength={120}
        onChange={(e) => setQuery(e.target.value)}
      />
      <Field label={label}>
        <select
          value={value}
          onChange={(e) =>
            onChange(options.find((i) => i.id === e.target.value) ?? { id: '', name: '' })
          }
        >
          <option value="">{t('permissions.select')}</option>
          {options.map((i) => (
            <option value={i.id} key={i.id}>
              {i.name}
            </option>
          ))}
        </select>
      </Field>
      {list.hasMore && (
        <button type="button" className="text-btn" onClick={list.more}>
          {t('workspace.more')}
        </button>
      )}
      <Notice error={list.error} />
    </div>
  );
}
export function Tokens({
  values,
  label,
  remove,
}: {
  values: string[];
  label: (s: string) => string;
  remove?: (s: string) => void;
}) {
  const { t } = useText();
  return (
    <div className="perm-tokens">
      {values.length ? (
        values.map((v) => (
          <span key={v} className="perm-token">
            {label(v)}
            {remove && (
              <button
                type="button"
                aria-label={t('permissions.pair', { first: t('permissions.remove'), second: label(v) })}
                onClick={() => remove(v)}
              >
                <Icon name="close" />
              </button>
            )}
          </span>
        ))
      ) : (
        <span className="perm-muted">{t('permissions.empty')}</span>
      )}
    </div>
  );
}
export function PrincipalEditor({
  values,
  change,
  directory,
  label,
  levels = false,
}: {
  values: string[];
  change: (v: string[]) => void;
  directory: string;
  label: (s: string) => string;
  levels?: boolean;
}) {
  const { t } = useText();
  const [kind, setKind] = useState('role');
  const [item, setItem] = useState<Named>();
  const keyed = kind === 'role' || kind === 'group' || kind === 'user';
  const token = keyed ? item?.id && kind + ':' + item.id : kind;
  return (
    <div className="perm-editor">
      <Tokens values={values} label={label} remove={(v) => change(values.filter((x) => v !== x))} />
      <Field label={t('permissions.kind')}>
        <select
          value={kind}
          onChange={(e) => {
            setKind(e.target.value);
            setItem(undefined);
          }}
        >
          {[
            'role',
            'group',
            'user',
            ...(levels ? [] : ['author', 'assignee', 'anyone', 'authenticated', 'sysadmin']),
          ].map((k) => (
            <option key={k} value={k}>
              {t(('permissions.' + k) as MessageKey)}
            </option>
          ))}
        </select>
      </Field>
      {keyed && (
        <PickEntry
          key={kind}
          path={directory + '/' + paths[kind]}
          label={t(('permissions.' + kind) as MessageKey)}
          value={item?.id ?? ''}
          initial={item}
          onChange={setItem}
        />
      )}
      <button
        type="button"
        className="btn"
        disabled={!token || values.includes(token)}
        onClick={() => token && change([...values, token])}
      >
        {t('permissions.add')}
      </button>
    </div>
  );
}
