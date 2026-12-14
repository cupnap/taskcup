import { useState } from 'react';
import { useOutletContext, useParams } from 'react-router-dom';
import { actions, idSchema, type DirectoryAssignment, type Project } from '@taskcup/shared';
import { command, get } from '../../client';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import {
  PickEntry,
  Tokens,
  useActionLabel,
  usePrincipalLabel,
  type Named,
  type Scheme,
} from './controls';
import { ProjectSecurityScheme } from './ProjectSecurityScheme';
import { Matrix } from './Schemes';

const sections = ['scheme', 'assigned', 'check'] as const;
type Section = (typeof sections)[number];
type SchemePage = { scheme: Scheme; schemes: Named[]; nextCursor: string | null };

export function ProjectPermissions() {
  const { id } = useParams(),
    { t } = useText();
  const {project} = useOutletContext<{project: Project}>();
  const editable = project.actions.includes('permissions.manage');
  const [section, select] = useState<Section>('scheme'),
    [rev, bump] = useState(0);
  const path = '/projects/' + id + '/permissions';
  useProjectEvents(
    id,
    () => {},
    () => bump((v) => v + 1),
  );
  return (
    <section className="perm-page">
      <div className="perm-switch">
        {sections.map((key) => (
          <button key={key} aria-pressed={key === section} onClick={() => select(key)}>
            {t(`permissions.${key}`)}
          </button>
        ))}
      </div>
      {section === 'scheme' && <ProjectScheme key={`${rev}/${editable}`} path={path} editable={editable} />}
      {section === 'assigned' && <Assignments path={path} rev={rev} editable={editable} />}
      {section === 'check' && <Explain key={rev} path={path} />}
    </section>
  );
}
export function ProjectSecurityLevels() {
  const { id } = useParams();
  const { project } = useOutletContext<{ project: Project }>();
  return (
    <section className="perm-page">
      {id && <ProjectSecurityScheme key={id} projectId={id} editable={project.actions.includes('permissions.manage')} />}
    </section>
  );
}
function ProjectScheme({ path, editable }: { path: string; editable: boolean }) {
  const { t } = useText();
  const result = useResource<SchemePage>(path + '?limit=50');
  const [extra, setExtra] = useState<SchemePage>(),
    [older, setOlder] = useState<Named[]>([]);
  const [desired, choose] = useState('');
  const task = useTask();
  if (result.error) return <Notice error={result.error} />;
  if (!result.data) return <Loading />;
  const { scheme, schemes } = result.data;
  const options = Array.from(new Map([scheme, ...schemes, ...older].map((s) => [s.id, s])).values());
  const cursor = extra ? extra.nextCursor : result.data.nextCursor;
  return (
    <>
      {editable && <div className="perm-bar">
        <Field label={t('permissions.scheme')}>
          <select value={desired || scheme.id} onChange={(e) => choose(e.target.value)}>
            {options.map((s) => (
              <option value={s.id} key={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
        <button
          className="btn primary"
          disabled={task.busy || !desired || desired === scheme.id}
          onClick={() =>
            void task.run(async () => {
              await command(path, 'PUT', { schemeId: desired });
              choose('');
              result.refresh();
            }, 'workspace.saved')
          }
        >
          {t('permissions.apply')}
        </button>
        {cursor && (
          <button
            className="text-btn"
            disabled={task.busy}
            onClick={() =>
              void task.run(async () => {
                const next = await get<SchemePage>(
                  path + '?' + new URLSearchParams({ cursor, limit: '50' }),
                );
                setExtra(next);
                setOlder((items) => [...items, ...next.schemes]);
              })
            }
          >
            {t('workspace.more')}
          </button>
        )}
      </div>}
      {!editable && <h2>{scheme.name}</h2>}
      <Notice {...task} />
      <Matrix scheme={scheme} directory={path + '/directory'} />
    </>
  );
}
function Assignments({ path, rev, editable }: { path: string; rev: number; editable: boolean }) {
  const { t } = useText(),
    task = useTask();
  const [version, refresh] = useState(0),
    [kind, setKind] = useState<'user' | 'group'>('user');
  const [role, setRole] = useState<Named>(),
    [target, setTarget] = useState<Named>();
  const list = usePages<DirectoryAssignment>(path + '/assignments', version + rev);
  return (
    <section className="perm-box">
      <h2>{t('permissions.assigned')}</h2>
      {editable && <form
        className="perm-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (role && target)
            void task.run(async () => {
              await command(path + '/assignments', 'POST', {
                roleId: role.id,
                kind,
                subjectId: target.id,
              });
              refresh((v) => v + 1);
              setTarget(undefined);
            }, 'workspace.saved');
        }}
      >
        <PickEntry
          path={path + '/directory/roles'}
          label={t('permissions.role')}
          value={role?.id ?? ''}
          initial={role}
          onChange={setRole}
        />
        <Field label={t('permissions.kind')}>
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as typeof kind);
              setTarget(undefined);
            }}
          >
            <option value="user">{t('permissions.user')}</option>
            <option value="group">{t('permissions.group')}</option>
          </select>
        </Field>
        <PickEntry
          key={kind}
          path={path + '/directory/' + (kind === 'user' ? 'users' : 'groups')}
          label={t(`permissions.${kind}`)}
          value={target?.id ?? ''}
          initial={target}
          onChange={setTarget}
        />
        <button className="btn primary" disabled={!role?.id || !target?.id || task.busy}>
          {t('permissions.add')}
        </button>
      </form>}
      <Notice {...task} />
      <ul className="perm-records">
        {list.items.map((a) => (
          <li key={a.id}>
            <span>
              <b>{t('permissions.pair', { first: a.name, second: a.roleName })}</b>
            </span>
            {editable && <button
              className="text-btn"
              disabled={task.busy}
              onClick={() =>
                void task.run(async () => {
                  await command(path + '/assignments/' + a.id, 'DELETE');
                  refresh((v) => v + 1);
                }, 'workspace.saved')
              }
            >
              {t('permissions.remove')}
            </button>}
          </li>
        ))}
      </ul>
      {list.loaded && !list.items.length && (
        <p className="perm-muted">{t('permissions.noAssignments')}</p>
      )}
      {list.hasMore && (
        <button className="text-btn" onClick={list.more}>
          {t('workspace.more')}
        </button>
      )}
      <Notice error={list.error} />
    </section>
  );
}
type Explanation = {
  allowed: boolean | null;
  matched: string[];
  principals: string[];
  reason: 'granted' | 'no-match' | 'inactive' | 'hidden' | 'issue-required' | 'sysadmin' | 'project-archived';
};
function Explain({ path }: { path: string }) {
  const { t } = useText(),
    task = useTask(),
    actionLabel = useActionLabel(),
    label = usePrincipalLabel(path + '/directory');
  const [user, setUser] = useState<Named>(),
    [action, setAction] = useState('issue.view'),
    [issueReference, setIssue] = useState('');
  const [answer, setAnswer] = useState<Explanation>();
  return (
    <section className="perm-box">
      <h2>{t('permissions.check')}</h2>
      <form
        className="perm-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (user)
            void task.run(async () => {
              const params = new URLSearchParams({ userId: user.id, action });
              const reference = issueReference.trim();
              if (reference) params.set(idSchema.safeParse(reference).success ? 'issueId' : 'issueKey', reference);
              setAnswer(await get<Explanation>(path + '/explain?' + params));
            });
        }}
      >
        <PickEntry
          path={path + '/directory/accounts'}
          label={t('permissions.user')}
          value={user?.id ?? ''}
          initial={user}
          onChange={(v) => {
            setUser(v);
            setAnswer(undefined);
          }}
        />
        <Field label={t('permissions.action')}>
          <select
            value={action}
            onChange={(e) => {
              setAction(e.target.value);
              setAnswer(undefined);
            }}
          >
            {actions.map((a) => (
              <option key={a} value={a}>
                {t('permissions.pair', { first: actionLabel(a), second: a })}
              </option>
            ))}
          </select>
        </Field>
        <Input
          label={t('permissions.issueId')}
          value={issueReference}
          onChange={(e) => {
            setIssue(e.target.value);
            setAnswer(undefined);
          }}
        />
        <button className="btn primary" disabled={!user?.id || task.busy}>
          {t('permissions.check')}
        </button>
      </form>
      <Notice {...task} />
      {answer?.reason === 'sysadmin' && <p role="status">{t('permissions.sysadmin')}</p>}
      {answer && answer.reason !== 'sysadmin' && (
        <div role="status" className={'perm-answer ' + (answer.allowed ? 'granted' : 'denied')}>
          <h3>{t(answer.allowed ? 'permissions.allowed' : 'permissions.denied')}</h3>
          <p>
            {t(
              (
                {
                  granted: 'permissions.granted',
                  'no-match': 'permissions.noMatch',
                  inactive: 'permissions.inactive',
                  hidden: 'permissions.hidden',
                  'issue-required': 'permissions.issueRequired',
                  'project-archived': 'projects.archiveReadOnly',
                } as const
              )[answer.reason],
            )}
          </p>
          {!answer.allowed && answer.principals.length > 0 && <>
            <h4>{t('permissions.grantees')}</h4>
            <Tokens values={answer.principals} label={label} />
          </>}
          {answer.matched.length > 0 && <Tokens values={answer.matched} label={label} />}
        </div>
      )}
    </section>
  );
}
