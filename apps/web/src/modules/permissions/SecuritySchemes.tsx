import { useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { createIssueSecuritySchemeSchema, updateIssueSecuritySchemeSchema, type IssueSecurityScheme } from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, EmptyState, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { Dialog } from '../issue-config/controls';
import { adminPath, PrincipalEditor, Tokens, usePrincipalLabel } from './controls';
import {
  newLevelId, SecurityConfirm, SecurityMigrationProgress, SecurityReplacementFields, securitySchemesPath, type Replacements,
} from './SecuritySchemeControls';

type Level = IssueSecurityScheme['levels'][number];
export function SecuritySchemes() {
  const {user} = useSession();
  return user?.actions?.includes('permission-levels.admin') ? <SecuritySchemeCatalog /> : <Notice error="FORBIDDEN" />;
}

function SecuritySchemeCatalog() {
  const {t, number} = useText();
  const navigate = useNavigate();
  const createButton = useRef<HTMLButtonElement>(null);
  const [version, refresh] = useState(0);
  const [opening, open] = useState<{copy?: IssueSecurityScheme}>();
  const [removing, remove] = useState<IssueSecurityScheme>();
  const schemes = usePages<IssueSecurityScheme>(securitySchemesPath, version);
  const task = useTask();
  return <section className="perm-page">
    <Title title={t('permissions.securitySchemes')}>
      <button className="btn primary" type="button" ref={createButton} onClick={() => open({})}>
        <Icon name="plus" />{t('permissions.schemeCreate')}
      </button>
    </Title>
    <p className="muted">{t('permissions.schemeExplanation')}</p>
    {!schemes.loaded && !schemes.error && <Loading />}
    <Notice error={schemes.error} />
    <Notice success={task.success} />
    {schemes.loaded && !schemes.items.length && <EmptyState icon="shield" title={t('permissions.schemeEmpty')}
      hint={t('permissions.schemeEmptyHint')} />}
    {schemes.items.length > 0 && <section className="perm-box" aria-label={t('permissions.securitySchemes')}>
      <ul className="perm-records security-scheme-records">
        {schemes.items.map(scheme => <li key={scheme.id}>
          <div className="security-scheme-meta">
            <Link to={securitySchemesPath + '/' + scheme.id}>{scheme.name}</Link>
            {scheme.description && <p className="muted">{scheme.description}</p>}
          </div>
          <div className="perm-actions">
            <span className="muted">{t('permissions.schemeProjects', {count: number(scheme.projectCount)})}</span>
            <button className="text-btn" type="button" aria-label={t('permissions.schemeCopyAction', {name: scheme.name})}
              onClick={() => open({copy: scheme})}>{t('permissions.schemeCopy')}</button>
            {scheme.projectCount === 0 && !scheme.migrationId && <button className="text-btn" type="button"
              aria-label={t('permissions.schemeDeleteAction', {name: scheme.name})}
              onClick={() => {task.clear(); remove(scheme);}}>{t('permissions.remove')}</button>}
          </div>
        </li>)}
      </ul>
      {schemes.hasMore && <button type="button" className="text-btn" disabled={schemes.busy} onClick={schemes.more}>
        {t('workspace.more')}
      </button>}
    </section>}
    {opening && <CreateSecurityScheme copy={opening.copy} close={() => open(undefined)} saved={scheme => {
      open(undefined);
      navigate(securitySchemesPath + '/' + scheme.id);
    }} />}
    {removing && <SecurityConfirm title={t('permissions.schemeDelete', {name: removing.name})}
      label={t('permissions.remove')} danger close={() => remove(undefined)} busy={task.busy} confirm={() => {
        void task.run(async () => {
          await command(securitySchemesPath + '/' + removing.id, 'DELETE');
          remove(undefined);
          refresh(value => value + 1);
          requestAnimationFrame(() => createButton.current?.focus());
        }, 'workspace.saved');
      }}>
      <p>{t('permissions.schemeDeleteHint')}</p>
      <Notice error={task.error} />
    </SecurityConfirm>}
  </section>;
}

function CreateSecurityScheme({copy, close, saved}: {
  copy?: IssueSecurityScheme; close: () => void; saved: (scheme: IssueSecurityScheme) => void;
}) {
  const {t} = useText();
  const [name, rename] = useState('');
  const [description, describe] = useState(copy?.description ?? '');
  const task = useTask();
  return <Dialog title={t(copy ? 'permissions.schemeCopy' : 'permissions.schemeCreate')} close={close} busy={task.busy}>
    <form className="security-scheme-fields" onSubmit={event => {
      event.preventDefault();
      if (task.busy || !name.trim()) return;
      const ids = new Map(copy?.levels.map(level => [level.id, newLevelId()]));
      const levels = copy?.levels.map(level => ({...level, id: ids.get(level.id)!})) ?? [];
      void task.run(async () => {
        const scheme = await send<IssueSecurityScheme>(securitySchemesPath, 'POST', createIssueSecuritySchemeSchema, {
          name, description, levels, defaultLevelId: ids.get(copy?.defaultLevelId ?? '') ?? null,
        });
        saved(scheme);
      });
    }}>
      <Input label={t('permissions.name')} required maxLength={120} data-initial-focus
        value={name} onChange={event => rename(event.target.value)} disabled={task.busy} />
      <Field label={t('permissions.schemeDescription')}>
        <textarea maxLength={2000} rows={3} value={description} disabled={task.busy}
          onChange={event => describe(event.target.value)} />
      </Field>
      <Notice error={task.error} />
      <div className="button-row security-scheme-form-actions">
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
        <button type="submit" className="btn primary" disabled={task.busy || !name.trim()}>{t('permissions.create')}</button>
      </div>
    </form>
  </Dialog>;
}

export function SecuritySchemeDetails() {
  const {schemeId} = useParams();
  const {user} = useSession();
  const allowed = user?.actions?.includes('permission-levels.admin');
  const path = allowed && schemeId ? securitySchemesPath + '/' + schemeId : null;
  const resource = useResource<IssueSecurityScheme>(path);
  const {t} = useText();
  if (!allowed) return <Notice error="FORBIDDEN" />;
  return <section className="perm-page">
    <Link className="security-scheme-crumb" to={securitySchemesPath}>{t('permissions.securitySchemes')}</Link>
    <Notice error={resource.error} />
    {!resource.data && !resource.error && <Loading />}
    {resource.data && <SecuritySchemeEditor key={resource.data.id} loaded={resource.data} />}
  </section>;
}

function SecuritySchemeEditor({loaded}: {loaded: IssueSecurityScheme}) {
  const {t, number} = useText();
  const principal = usePrincipalLabel(adminPath);
  const [current, setCurrent] = useState(loaded);
  const [name, rename] = useState(current.name);
  const [description, describe] = useState(current.description);
  const [levels, setLevels] = useState(current.levels);
  const [defaultLevelId, setDefault] = useState(current.defaultLevelId);
  const [levelEditor, editLevel] = useState<Level>();
  const [required, setRequired] = useState<string[]>([]);
  const [replace, setReplace] = useState(false);
  const [replacements, setReplacements] = useState<Replacements>({});
  const [settled, markSettled] = useState<string>();
  const task = useTask();
  const replacing = current.levels.filter(level => !levels.some(candidate => level.id === candidate.id));
  const blocked = !!current.migrationId && settled !== current.migrationId;
  const changed = name.trim() !== current.name || description.trim() !== current.description ||
    levels !== current.levels || defaultLevelId !== current.defaultLevelId;
  const path = securitySchemesPath + '/' + current.id;

  function save() {
    void task.run(async () => {
      try {
        const saved = await send<IssueSecurityScheme>(path, 'PUT', updateIssueSecuritySchemeSchema, {
          name, description, levels, defaultLevelId, version: current.version, replacements,
        });
        setCurrent(saved);
        rename(saved.name);
        describe(saved.description);
        setLevels(saved.levels);
        setDefault(saved.defaultLevelId);
        setRequired([]);
        setReplacements({});
        setReplace(false);
      } catch (error) {
        if (error instanceof RequestError && error.code === 'SECURITY_LEVEL_REPLACEMENT_REQUIRED') {
          const {levelId} = (error.details ?? {}) as {levelId?: unknown};
          if (typeof levelId === 'string' && replacing.some(level => level.id === levelId)) {
            setRequired(previous => previous.includes(levelId) ? previous : [...previous, levelId]);
            setReplace(true);
          }
        }
        throw error;
      }
    }, 'workspace.saved');
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (blocked || task.busy || !changed || !name.trim()) return;
    save();
  }
  return <>
    <Title title={current.name}><Badge text={t('permissions.schemeProjects', {count: number(current.projectCount)})} /></Title>
    {current.migrationId && <SecurityMigrationProgress migrationId={current.migrationId}
      onComplete={() => markSettled(current.migrationId!)} />}
    <form onSubmit={submit}>
      <section className="perm-box" aria-label={t('permissions.securityScheme')}>
        <div className="security-scheme-fields">
          <Input label={t('permissions.name')} required maxLength={120} value={name} onChange={event => rename(event.target.value)}
            disabled={task.busy || blocked} />
          <Field label={t('permissions.schemeDescription')}>
            <textarea maxLength={2000} rows={3} value={description} disabled={task.busy || blocked}
              onChange={event => describe(event.target.value)} />
          </Field>
        </div>
      </section>
      <section className="perm-box">
        <div className="security-scheme-heading">
          <h2>{t('permissions.levels')}</h2>
          <button className="btn" type="button" disabled={task.busy || blocked}
            onClick={() => editLevel({id: newLevelId(), name: '', description: '', principals: []})}>
            <Icon name="plus" />{t('permissions.newLevel')}
          </button>
        </div>
        {levels.length ? <ul className="perm-records security-scheme-records">
          {levels.map(level => <li key={level.id}>
            <div className="security-scheme-meta security-scheme-default">
              <strong>{level.name}</strong>
              {defaultLevelId === level.id && <div><Badge text={t('permissions.defaultLevelBadge')} variant="live" /></div>}
              {level.description && <p className="muted">{level.description}</p>}
              <Tokens values={level.principals} label={principal} />
            </div>
            <div className="perm-actions">
              <button className="text-btn" type="button" disabled={task.busy || blocked}
                aria-label={t('permissions.levelEdit', {name: level.name})} onClick={() => editLevel(level)}>
                {t('permissions.edit')}
              </button>
              <button className="text-btn" type="button" disabled={task.busy || blocked}
                aria-label={t('permissions.levelRemove', {name: level.name})} onClick={() => {
                  setLevels(levels.filter(candidate => candidate.id !== level.id));
                  if (defaultLevelId === level.id) setDefault(null);
                  setRequired([]);
                  setReplacements({});
                }}>{t('permissions.remove')}</button>
            </div>
          </li>)}
        </ul> : <p className="muted">{t('permissions.noLevels')}</p>}
        <div className="security-scheme-fields">
          <Field label={t('permissions.defaultLevel')}>
            <select value={defaultLevelId ?? ''} onChange={event => setDefault(event.target.value || null)}
              disabled={task.busy || blocked || !levels.length}>
              <option value="">{t('permissions.noLevel')}</option>
              {levels.map(level => <option key={level.id} value={level.id}>{level.name}</option>)}
            </select>
          </Field>
        </div>
      </section>
      {!replace && <Notice {...task} />}
      <div className="button-row">
        <button type="submit" className="btn primary" disabled={task.busy || blocked || !changed || !name.trim()}>
          {t('workspace.save')}
        </button>
        {changed && <button type="button" className="btn" disabled={task.busy || blocked} onClick={() => {
          rename(current.name);
          describe(current.description);
          setLevels(current.levels);
          setDefault(current.defaultLevelId);
          setRequired([]);
          setReplacements({});
          task.clear();
        }}>{t('workspace.cancel')}</button>}
      </div>
    </form>
    {levelEditor && <SecurityLevelEditor level={levelEditor} close={() => editLevel(undefined)} label={principal}
      existing={levels} save={updated => {
        setLevels(levels.some(level => level.id === updated.id) ?
          levels.map(level => level.id === updated.id ? updated : level) : [...levels, updated]);
        task.clear();
        editLevel(undefined);
      }} />}
    {replace && <SecurityConfirm title={t('permissions.levelRemovalTitle')} close={() => setReplace(false)}
      label={t('workspace.save')} busy={task.busy} confirm={save}
      disabled={required.some(id => !Object.hasOwn(replacements, id))}>
      <SecurityReplacementFields sources={replacing} targets={levels} selected={replacements} set={setReplacements}
        required={required} disabled={task.busy} />
      <Notice error={task.error} />
    </SecurityConfirm>}
  </>;
}

function SecurityLevelEditor({level, existing, save, close, label}: {
  level: Level; existing: Level[]; save: (level: Level) => void; close: () => void; label: (value: string) => string;
}) {
  const {t} = useText();
  const [name, rename] = useState(level.name);
  const [description, describe] = useState(level.description ?? '');
  const [values, change] = useState(level.principals);
  const duplicate = existing.some(candidate => candidate.id !== level.id && candidate.name === name.trim());
  return <Dialog title={level.name ? t('permissions.levelEdit', {name: level.name}) : t('permissions.newLevel')}
    close={close} busy={false}>
    <form className="security-scheme-fields" onSubmit={event => {
      event.preventDefault();
      if (!duplicate && name.trim()) save({...level, name: name.trim(), description, principals: values});
    }}>
      <Input label={t('permissions.name')} required maxLength={120} data-initial-focus
        value={name} onChange={event => rename(event.target.value)} />
      {duplicate && <p role="alert" className="notice error">{t('permissions.levelDuplicate')}</p>}
      <Field label={t('permissions.schemeDescription')}>
        <textarea maxLength={2000} rows={2} value={description} onChange={event => describe(event.target.value)} />
      </Field>
      <PrincipalEditor values={values} change={change} label={label} directory={adminPath} levels />
      <div className="button-row security-scheme-form-actions">
        <button type="button" className="btn" onClick={close}>{t('workspace.cancel')}</button>
        <button type="submit" className="btn primary" disabled={duplicate || !name.trim()}>{t('permissions.levelDone')}</button>
      </div>
    </form>
  </Dialog>;
}
