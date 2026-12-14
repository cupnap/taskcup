import { useId, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { issueConfigProjectUpdateSchema, type IssueConfigProject, type IssueConfigProjectUpdate, type Project } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Field, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { DefaultBadge, removedInUse, ReplacementFields, replacementsFor, type Member, type UsageByValue } from './controls';
import { MigrationProgress, useMigrationLocation } from './Migration';

type Scheme = IssueConfigProject['typeSchemes'][number];
type ProjectUsage = {types: UsageByValue; priorities: UsageByValue};
type StatusReplacements = IssueConfigProjectUpdate['statusReplacements'];

export function ProjectIssueConfig() {
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  const {user} = useSession();
  const path = base + '/issue-config';
  const canAssign = !!user?.actions?.includes('issue-config.project.assign');
  const result = useResource<IssueConfigProject>(path);
  if (result.error) return <Notice error={result.error} />;
  if (!result.data) return <Loading />;
  return <SchemeAssignment key={project.id + '/' + result.data.version} path={path} initial={result.data} refresh={result.refresh}
    readOnly={!canAssign || project.archived} archived={project.archived} />;
}

function SchemeAssignment({path, initial, readOnly, archived, refresh}: {
  path: string; initial: IssueConfigProject; readOnly: boolean; archived: boolean; refresh: () => void;
}) {
  const {t} = useText();
  const title = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [current, setCurrent] = useState(initial);
  const [typeId, setType] = useState(initial.typeSchemeId);
  const [priorityId, setPriority] = useState(initial.prioritySchemeId);
  const [typeReplacements, setTypeReplacements] = useState<Record<string, string>>({});
  const [priorityReplacements, setPriorityReplacements] = useState<Record<string, string>>({});
  const [statusReplacements, setStatusReplacements] = useState<StatusReplacements>({});
  const task = useTask();
  const {migrationId, track} = useMigrationLocation();
  const [saved, setSaved] = useState(false);
  const usage = useResource<ProjectUsage>(readOnly ? null : path + '/usage');
  const types = current.typeSchemes.find(scheme => scheme.id === typeId);
  const priorities = current.prioritySchemes.find(scheme => scheme.id === priorityId);
  const oldTypes = current.typeSchemes.find(scheme => scheme.id === current.typeSchemeId);
  const oldPriorities = current.prioritySchemes.find(scheme => scheme.id === current.prioritySchemeId);
  const changed = current.typeSchemeId !== typeId || current.prioritySchemeId !== priorityId;
  const selectedTypes = replacementsFor(oldTypes?.memberIds ?? [], types?.memberIds ?? [], typeReplacements, usage.data?.types);
  const selectedPriorities = replacementsFor(oldPriorities?.memberIds ?? [], priorities?.memberIds ?? [],
    priorityReplacements, usage.data?.priorities);
  const missingTypes = removedInUse(oldTypes?.memberIds ?? [], types?.memberIds ?? [], usage.data?.types)
    .some(id => !selectedTypes[id]);
  const missingPriorities = removedInUse(oldPriorities?.memberIds ?? [], priorities?.memberIds ?? [], usage.data?.priorities)
    .some(id => !selectedPriorities[id]);
  const blocked = readOnly || task.busy || !changed || !types || !priorities || !usage.data || !!usage.error ||
    missingTypes || missingPriorities;

  function resetTypeReplacements() {
    setTypeReplacements({});
    setStatusReplacements({});
  }

  function replaceType(id: string, replacement: string) {
    setTypeReplacements(old => ({...old, [id]: replacement}));
    setStatusReplacements(old => {
      const next = {...old};
      delete next[id];
      return next;
    });
  }

  return <section className="issue-config-screen issue-config-project" aria-labelledby={title}>
    <header>
      <h2 id={title} ref={heading} tabIndex={-1}>{t('issue-config.projectTitle')}</h2>
      <p className="muted issue-config-intro">{t('issue-config.projectIntro')}</p>
      {readOnly && <p className="muted">{t(archived ? 'issue-config.projectArchived' : 'issue-config.projectReadOnly')}</p>}
    </header>
    {!readOnly && migrationId && <MigrationProgress key={migrationId} id={migrationId}
      dismiss={() => {track(); heading.current?.focus();}} onComplete={usage.refresh} />}
    <form className="issue-config-form" onSubmit={event => {
      event.preventDefault();
      if (blocked) return;
      setSaved(false);
      void task.run(async () => {
        const next = await send<IssueConfigProject>(path, 'PUT', issueConfigProjectUpdateSchema, {
          typeSchemeId: typeId, prioritySchemeId: priorityId, version: current.version,
          typeReplacements: selectedTypes,
          statusReplacements,
          priorityReplacements: selectedPriorities,
        });
        setCurrent(next);
        setType(next.typeSchemeId);
        setPriority(next.prioritySchemeId);
        resetTypeReplacements();
        setPriorityReplacements({});
        if (next.migrationId) track(next.migrationId);
        else setSaved(true);
        usage.refresh();
      });
    }}>
      <div className="issue-config-project-schemes">
        <div className="panel">
          <SchemeSelect label={t('issue-config.typeScheme')} options={current.typeSchemes} current={types} members={current.types}
            disabled={readOnly || task.busy} change={id => {setSaved(false); setType(id); resetTypeReplacements();}} />
          {types && <ReplacementFields before={oldTypes?.memberIds ?? []} after={types.memberIds} members={current.types}
            usage={usage.data?.types} selected={selectedTypes} disabled={task.busy} change={replaceType} />}
          <WorkflowStatusMapping configuration={current} types={selectedTypes} selected={statusReplacements} disabled={task.busy}
            change={(type, from, to) => setStatusReplacements(old => ({...old, [type]: {...old[type], [from]: to}}))} />
        </div>
        <div className="panel">
          <SchemeSelect label={t('issue-config.priorityScheme')} options={current.prioritySchemes} current={priorities}
            members={current.priorities} globalOrder disabled={readOnly || task.busy} change={id => {setSaved(false); setPriority(id); setPriorityReplacements({});}} />
          {priorities && <ReplacementFields before={oldPriorities?.memberIds ?? []} after={priorities.memberIds}
            members={current.priorities} usage={usage.data?.priorities} selected={selectedPriorities} disabled={task.busy}
            change={(id, replacement) => setPriorityReplacements(old => ({...old, [id]: replacement}))} />}
        </div>
      </div>
      {!readOnly && !usage.data && !usage.error && <Loading />}
      <Notice error={usage.error} />
      {(usage.error || task.error === 'ISSUE_CONFIG_REPLACEMENT_REQUIRED') &&
        <div><button type="button" className="text-btn" onClick={usage.refresh}>{t('issue-config.refresh')}</button></div>}
      <Notice error={task.error} success={saved ? 'workspace.saved' : undefined} />
      {task.error === 'ISSUE_CONFIG_STALE' && <div>
        <button type="button" className="text-btn" onClick={refresh}>{t('issue-config.refresh')}</button>
      </div>}
      {!readOnly && <div className="button-row">
        <button type="submit" className="btn primary" disabled={blocked}>
          {t('workspace.save')}
        </button>
        {changed && <button type="button" className="btn" disabled={task.busy} onClick={() => {
          setType(current.typeSchemeId);
          setPriority(current.prioritySchemeId);
          resetTypeReplacements();
          setPriorityReplacements({});
        }}>{t('workspace.cancel')}</button>}
      </div>}
    </form>
  </section>;
}

function WorkflowStatusMapping({configuration, types, selected, disabled, change}: {
  configuration: IssueConfigProject; types: Record<string, string>; selected: StatusReplacements; disabled: boolean;
  change: (type: string, from: string, to: string) => void;
}) {
  const {t} = useText();
  const names = new Map(configuration.types.map(type => [type.id, type.name]));
  const statuses = new Map(configuration.workflowStatuses.map(status => [status.id, status.name]));
  const workflow = (id: string) => configuration.typeWorkflows[id] ?? configuration.defaultWorkflow;
  const fields = Object.entries(types).flatMap(([sourceId, targetId]) => {
    const target = workflow(targetId);
    return workflow(sourceId).statusIds.filter(id => !target.statusIds.includes(id))
      .map(statusId => ({sourceId, statusId, target}));
  });

  if (!fields.length) return null;
  return <fieldset className="issue-config-replacements">
    <legend>{t('issue-config.statusReplacements')}</legend>
    <p className="muted">{t('issue-config.statusReplacementsHint')}</p>
    {fields.map(({sourceId, statusId, target}) =>
      <Field key={sourceId + '/' + statusId} label={t('issue-config.statusReplacement', {
        type: names.get(sourceId)!, status: statuses.get(statusId)!,
      })}>
        <select value={selected[sourceId]?.[statusId] ?? target.initialStatusId} disabled={disabled}
          onChange={event => change(sourceId, statusId, event.target.value)}>
          {target.statusIds.map(id => <option key={id} value={id}>{statuses.get(id)}</option>)}
        </select>
      </Field>)}
  </fieldset>;
}

function SchemeSelect({label, options, current, members, globalOrder, disabled, change}: {
  label: string; options: Scheme[]; current?: Scheme; members: Member[];
  globalOrder?: boolean; disabled: boolean; change: (id: string) => void;
}) {
  const {t} = useText();
  const index = new Map(members.map(item => [item.id, item]));
  const ids = globalOrder ? members.filter(member => current?.memberIds.includes(member.id)).map(member => member.id) : current?.memberIds;
  return <>
    <Field label={label}>
      <select value={current?.id ?? ''} disabled={disabled} onChange={event => change(event.target.value)} required>
        {options.map(scheme => <option key={scheme.id} value={scheme.id}>{scheme.name}</option>)}
      </select>
    </Field>
    {current?.description && <p className="muted issue-config-description">{current.description}</p>}
    {current && <ul className="issue-config-preview" aria-label={t('issue-config.members')}>
      {ids?.flatMap(id => {
        const member = index.get(id);
        return member ? [<li key={id}>
          <span>{member.name}</span>{id === current.defaultId && <DefaultBadge />}
        </li>] : [];
      })}
    </ul>}
  </>;
}
