import { useState } from 'react';
import type { Issue, IssueLevelSelection, IssueSecurityCreationOptions, PermissionLevel } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Badge, Field, Input, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { issuePath } from '../issues/api';
import { PrincipalEditor, Tokens, usePrincipalLabel } from './controls';

type Level = PermissionLevel;
export function Levels({ path, directory, rev, editable, defaultLevelId }: {
  path: string; directory: string; rev: number; editable: boolean; defaultLevelId?: string | null;
}) {
  const { t } = useText(),
    task = useTask(),
    label = usePrincipalLabel(directory);
  const [version, refresh] = useState(0),
    [opened, open] = useState<Level>();
  const list = usePages<Level>(path, version + rev);
  function saved() {
    open(undefined);
    refresh((v) => v + 1);
  }
  return (
    <section className="perm-box">
      <div className="perm-section-head">
        <h2>{t('permissions.levels')}</h2>
        {editable && <button className="btn" onClick={() => open({ id: '', name: '', principals: [] })}>
          {t('permissions.newLevel')}
        </button>}
      </div>
      {editable && opened && (
        <LevelEditor
          key={opened.id}
          level={opened}
          path={path}
          directory={directory}
          saved={saved}
          cancel={() => open(undefined)}
          label={label}
        />
      )}
      <ul className="perm-records">
        {list.items.map((level) => (
          <li key={level.id}>
            <div className="security-scheme-meta security-scheme-default">
              <b>{level.name}</b>
              {defaultLevelId === level.id && <div><Badge text={t('permissions.defaultLevelBadge')} variant="live" /></div>}
              {level.description && <p className="muted">{level.description}</p>}
              <Tokens values={level.principals} label={label} />
            </div>
            {editable && <div className="perm-actions">
              <button className="text-btn" onClick={() => open(level)}>
                {t('permissions.edit')}
              </button>
              <button
                className="text-btn"
                disabled={task.busy}
                onClick={() =>
                  void task.run(async () => {
                    await command(path + '/' + level.id, 'DELETE');
                    saved();
                  }, 'workspace.saved')
                }
              >
                {t('permissions.remove')}
              </button>
            </div>}
          </li>
        ))}
      </ul>
      {list.loaded && !list.items.length && <p className="perm-muted">{t('permissions.noLevels')}</p>}
      {list.hasMore && (
        <button className="text-btn" onClick={list.more}>
          {t('workspace.more')}
        </button>
      )}
      <Notice error={list.error} />
      <Notice {...task} />
    </section>
  );
}
function LevelEditor({
  level,
  path,
  directory,
  label,
  saved,
  cancel,
}: {
  level: Level;
  path: string;
  directory: string;
  label: (s: string) => string;
  saved: () => void;
  cancel: () => void;
}) {
  const { t } = useText(),
    task = useTask();
  const [name, rename] = useState(level.name),
    [values, change] = useState(level.principals);
  return (
    <form
      className="perm-form"
      onSubmit={(e) => {
        e.preventDefault();
        void task.run(async () => {
          await command(level.id ? path + '/' + level.id : path, level.id ? 'PATCH' : 'POST', {
            name,
            principals: values,
          });
          saved();
        });
      }}
    >
      <Input
        label={t('permissions.name')}
        required
        maxLength={120}
        value={name}
        onChange={(e) => rename(e.target.value)}
      />
      <PrincipalEditor values={values} change={change} label={label} directory={directory} levels />
      <div className="perm-actions">
        <button className="btn primary" disabled={!name.trim() || task.busy}>
          {t('workspace.save')}
        </button>
        <button type="button" className="btn" onClick={cancel}>
          {t('workspace.cancel')}
        </button>
      </div>
      <Notice {...task} />
    </form>
  );
}
export function IssueSecurityCreateField({projectId}: {projectId: string}) {
  const {t} = useText();
  const path = '/projects/' + projectId + '/permission-levels/create-options';
  const {data, error} = useResource<IssueSecurityCreationOptions>(path);
  if (error) return <Notice error={error} />;
  if (!data?.canSet) return null;
  const defaultLevel = data.levels.find(level => level.id === data.defaultLevelId);
  return <Field label={t('permissions.level')}>
    <select name="securityLevelId" defaultValue="">
      <option value="">{defaultLevel ? t('permissions.createSchemeDefaultName', {name: defaultLevel.name}) : t('permissions.createSchemeDefault')}</option>
      <option value="none">{t('permissions.noLevel')}</option>
      {data.levels.map(level => <option key={level.id} value={level.id}>{level.name}</option>)}
    </select>
  </Field>;
}

export function IssueSecurity({ issue, refresh }: { issue: Issue; refresh: () => void }) {
  const { t } = useText(),
    task = useTask();
  const path = issuePath(issue.key) + '/security';
  const result = useResource<IssueLevelSelection>(path);
  if (result.error) return <Notice error={result.error} />;
  if (!result.data) return null;
  const { level, levelId, levels } = result.data;
  return (
    <div className="perm-issue-level">
      {!issue.type.subtask && issue.actions.includes('permissions.security') ? (
        <Field label={t('permissions.level')}>
          <select
            value={levelId ?? ''}
            disabled={task.busy}
            onChange={(e) => {
              const next = e.target.value || null;
              void task.run(async () => {
                await command(path, 'PUT', { levelId: next });
                result.refresh();
                refresh();
              });
            }}
          >
            <option value="">{t('permissions.noLevel')}</option>
            {levels.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
        </Field>
      ) : (
        <dl>
          <dt>{t('permissions.level')}</dt>
          <dd>{level?.name ?? t('permissions.noLevel')}</dd>
        </dl>
      )}
      <Notice {...task} />
    </div>
  );
}
