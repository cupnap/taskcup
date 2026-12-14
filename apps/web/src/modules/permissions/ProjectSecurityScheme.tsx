import { useState } from 'react';
import { Link } from 'react-router-dom';
import { attachIssueSecuritySchemeSchema, type IssueSecurityAssociation, type IssueSecurityImpact, type IssueSecurityScheme } from '@taskcup/shared';
import { send, RequestError } from '../../client';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { useSession } from '../../session';
import { Field, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Levels } from './Levels';
import {
  SecurityConfirm, SecurityMigrationProgress, SecurityReplacementFields, securitySchemesPath, type Replacements,
} from './SecuritySchemeControls';

export function ProjectSecurityScheme({projectId, editable}: {projectId: string; editable: boolean}) {
  const {t} = useText();
  const {user} = useSession();
  const assignable = editable && !!user?.actions?.includes('permission-levels.admin');
  const project = '/projects/' + projectId;
  const levels = project + '/permission-levels';
  const path = levels + '/scheme';
  const association = useResource<IssueSecurityAssociation>(path);
  const available = usePages<IssueSecurityScheme>(assignable ? securitySchemesPath : null);
  const [rev, refresh] = useState(0);
  const [choice, choose] = useState('');
  const [opened, open] = useState<{target: IssueSecurityScheme | null}>();
  const [job, setJob] = useState<string | null>();
  const data = association.data;

  function refreshProject() {
    association.refresh();
    refresh(value => value + 1);
  }
  useProjectEvents(projectId, () => {}, refreshProject);

  if (association.error) return <Notice error={association.error} />;
  if (!data) return <Loading />;

  const shared = data.schemeId !== null;
  const selected = choice || data.schemeId || '';
  const scheme = available.items.find(item => item.id === selected);
  const migrationId = data.migrationId ?? job;
  return <>
    <section className="perm-box">
      <div className="security-scheme-heading">
        <h2>{t('permissions.securityScheme')}</h2>
        {assignable && shared && <Link className="text-btn" to={securitySchemesPath + '/' + data.schemeId}>
          {t('permissions.edit')}
        </Link>}
      </div>
      <p className="security-scheme-meta"><strong>{data.name ?? t('permissions.schemeLocal')}</strong></p>
      <p className="muted">{t(shared ? (assignable ? 'permissions.schemeSharedHint' : 'permissions.schemeSharedReadOnly') :
        'permissions.schemeLocalHint')}</p>
      {assignable ? <>
        <div className="perm-line security-scheme-picker">
          <Field label={t('permissions.schemeSelect')}>
            <select value={selected} disabled={!!data.migrationId || !available.loaded}
              onChange={event => choose(event.target.value)}>
              {!shared && <option value="">{t('permissions.select')}</option>}
              {shared && !available.items.some(item => item.id === data.schemeId) &&
                <option value={data.schemeId!}>{data.name}</option>}
              {available.items.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
            </select>
          </Field>
          <button type="button" className="btn primary"
            disabled={!!data.migrationId || !scheme || selected === data.schemeId}
            onClick={() => scheme && open({target: scheme})}>
            {t(shared ? 'permissions.schemeSwitch' : 'permissions.schemeChoose')}
          </button>
          {shared && <button type="button" className="btn" disabled={!!data.migrationId} onClick={() => open({target: null})}>
            {t('permissions.schemeDetach')}
          </button>}
        </div>
        {available.hasMore && <button type="button" className="text-btn" disabled={available.busy} onClick={available.more}>
          {t('workspace.more')}
        </button>}
        <Notice error={available.error} />
      </> : null}
      {migrationId && assignable && <SecurityMigrationProgress migrationId={migrationId} onComplete={refreshProject} />}
      {data.migrationId && !assignable && <p className="security-scheme-status" role="status">{t('permissions.migrationPending')}</p>}
    </section>
    <Levels path={levels} directory={project + '/permissions/directory'} rev={rev} defaultLevelId={data.defaultLevelId}
      editable={editable && !shared && !data.migrationId} />
    {opened && <ProjectSecurityAssignment path={path} target={opened.target} switched={shared} close={() => open(undefined)}
      saved={result => {
        open(undefined);
        choose('');
        setJob(result.migrationId);
        refreshProject();
      }} />}
  </>;
}

function ProjectSecurityAssignment({path, target, switched, saved, close}: {
  path: string; target: IssueSecurityScheme | null; switched: boolean;
  saved: (result: IssueSecurityAssociation) => void; close: () => void;
}) {
  const {t} = useText();
  const [selected, setSelected] = useState<Replacements>({});
  const preview = useResource<IssueSecurityImpact>(target ? path + '/impact?' + new URLSearchParams({schemeId: target.id}) : null);
  const task = useTask();
  const action = target ? (switched ? 'permissions.schemeSwitch' : 'permissions.schemeChoose') : 'permissions.schemeDetach';
  const sources = preview.data?.levels ?? [];
  return <SecurityConfirm title={t(action)} label={t(action)} busy={task.busy} close={close}
    disabled={!!target && (!preview.data || sources.some(source => !Object.hasOwn(selected, source.id)))}
    confirm={() => void task.run(async () => {
      const replacements = Object.fromEntries(sources.map(source => [source.id, selected[source.id]]));
      try {
        saved(await send<IssueSecurityAssociation>(path, 'PUT', attachIssueSecuritySchemeSchema, {
          schemeId: target?.id ?? null, replacements,
        }));
      } catch (error) {
        if (error instanceof RequestError && error.code === 'SECURITY_LEVEL_REPLACEMENT_REQUIRED') preview.refresh();
        throw error;
      }
    })}>
    <p>{t(target ? 'permissions.schemeApplyHint' : 'permissions.schemeDetachHint')}</p>
    {target && <p className="security-scheme-meta"><strong>{target.name}</strong></p>}
    {target && !preview.data && !preview.error && <Loading />}
    <Notice error={preview.error} />
    {preview.error && <button type="button" className="text-btn" onClick={preview.refresh}>{t('workspace.retry')}</button>}
    {target && <SecurityReplacementFields sources={sources} targets={target.levels} selected={selected} set={setSelected}
      disabled={task.busy} />}
    <Notice error={task.error} />
  </SecurityConfirm>;
}
