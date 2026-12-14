import {useEffect,useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {command,send} from '../../client';
import {issueHierarchyLevel,projectManagementMigrationInputSchema,type IssueSecurityCreationOptions,type ProjectManagementMigration} from '@taskcup/shared';
import {useSession} from '../../session';
import {useText} from '../../i18n';
import {EmptyState, Field, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import type {ProjectContext} from './Detail';
import {useIssueOptions} from '../issues/api';
import {ProjectChoice} from './project-templates';

const pending = (job:ProjectManagementMigration) => job.state === 'queued' || job.state === 'running';
const polling = {interval:1500,until:(job:ProjectManagementMigration | undefined) => !!job && !pending(job)};

export function ProjectMigration() {
  const {t,number} = useText();
  const {project,base} = useOutletContext<ProjectContext>();
  const [target,setTarget] = useState('');
  const [version,setVersion] = useState(0);
  const team = project.management === 'team';
  const path = base + '/management-migrations';
  const list = usePages<ProjectManagementMigration>(team ? path : null,version);
  const task = useTask();
  const active = list.items.some(pending);
  if (!team) return <Notice error="NOT_FOUND" />;
  const refresh = () => setVersion(value => value + 1);
  return <div className="form-column">
    <h2 className="section-heading">{t('projects.migration')}</h2>
    <form className="panel stack" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      if (!window.confirm(t('projects.migrationConfirm'))) return;
      const mappings = [...values].filter(([,value]) => Boolean(value));
      const typeMappings = Object.fromEntries(mappings.flatMap(([key,value]) => key.startsWith('type:') ? [[key.slice(5),value]] : []));
      const securityLevelMappings = Object.fromEntries(mappings.flatMap(([key,value]) => key.startsWith('level:') ? [[key.slice(6),value === 'none' ? null : value]] : []));
      void task.run(async () => {
        await send<ProjectManagementMigration>(path,'POST',projectManagementMigrationInputSchema,{targetProjectId:target,typeMappings,securityLevelMappings});
        setTarget('');
        refresh();
      },'projects.migrationStarted');
    }}>
      <p className="muted">{t('projects.migrationHelp')}</p>
      <ProjectChoice label={t('projects.targetProject')} value={target} onChange={setTarget} exclude={project.id} companyOnly />
      {target && <MigrationMappings source={project.id} target={target} key={target} />}
      <div><button className="btn primary" disabled={!target || active || task.busy || !list.loaded || project.archived}>{t('projects.startMigration')}</button></div>
      <Notice {...task} />
    </form>
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <div className="table-panel"><table className="project-admin-table">
      <thead><tr><th scope="col">{t('projects.targetProject')}</th><th scope="col">{t('projects.status')}</th><th scope="col">{t('projects.migrationProgress')}</th></tr></thead>
      <tbody>{list.items.map(job => <MigrationRow key={job.id} path={path + '/' + job.id} initial={job} format={number} onSettled={refresh} />)}</tbody>
    </table></div> : <EmptyState icon="arrow" title={t('projects.noMigrations')} hint={t('projects.noMigrationsHelp')} />)}
    {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </div>;
}

function MigrationRow({path,initial,format,onSettled}: {path:string; initial:ProjectManagementMigration; format:(value:number)=>string; onSettled:() => void}) {
  const {t,errorText} = useText();
  const task = useTask();
  const status = useResource<ProjectManagementMigration>(pending(initial) ? path : null,polling);
  const job = status.data ?? initial;
  useEffect(() => {if (pending(initial) && !pending(job)) onSettled();},[initial,job,onSettled]);
  return <tr>
    <td><MigrationProjectName id={job.targetProjectId} /></td>
    <td><span role="status">{t(`projects.migration.${job.state}`)}</span>{job.errorCode && <small>{errorText(job.errorCode)}</small>}<Notice error={status.error} /></td>
    <td>{t('projects.migrationCount',{processed:format(job.processed),total:format(job.total)})}
      {job.state === 'failed' && <div><button className="text-btn" type="button" disabled={task.busy} onClick={() => void task.run(async () => {
        await command(path + '/retry','POST',{});
        onSettled();
      })}>{t('workspace.retry')}</button><Notice error={task.error} /></div>}
    </td>
  </tr>;
}

function MigrationProjectName({id}: {id:string}) {
  const {t} = useText();
  const {user} = useSession();
  const settings = user?.actions?.includes('project.settings.list');
  const project = useResource<{name:string}>('/projects/' + id + (settings ? '/settings' : ''));
  return project.data?.name ?? t('projects.unknownTargetProject');
}

function MigrationMappings({source,target}: {source:string;target:string}) {
  const {t} = useText();
  const [loaded,setLoaded] = useState(false);
  const sourceTypes = useIssueOptions(loaded ? source : undefined);
  const targetTypes = useIssueOptions(loaded ? target : undefined);
  const sourceLevels = useResource<IssueSecurityCreationOptions>(loaded ? '/projects/' + source + '/permission-levels/create-options' : null);
  const targetLevels = useResource<IssueSecurityCreationOptions>(loaded ? '/projects/' + target + '/permission-levels/create-options' : null);
  const types = targetTypes.data?.types ?? [];
  const levels = targetLevels.data?.levels ?? [];
  return <details className="project-migration-mappings" onToggle={event => {if (event.currentTarget.open) setLoaded(true);}}>
    <summary>{t('projects.migrationMappings')}</summary>
    <div className="stack">
      <Notice error={sourceTypes.error ?? targetTypes.error ?? sourceLevels.error ?? targetLevels.error} />
      {!sourceTypes.data && !sourceTypes.error && <Loading />}
      {!!sourceTypes.data?.types.length && <h3>{t('projects.workTypes')}</h3>}
      {sourceTypes.data?.types.map(type => <Field key={type.id} label={type.name}>
        <select name={'type:' + type.id} defaultValue="">
          <option value="">{t('projects.migrationAutomatic')}</option>
          {types.filter(option => issueHierarchyLevel(option) === issueHierarchyLevel(type)).map(option =>
            <option key={option.id} value={option.id}>{option.name}</option>)}
        </select>
      </Field>)}
      {!!sourceLevels.data?.levels.length && <h3>{t('projects.migrationSecurityLevels')}</h3>}
      {sourceLevels.data?.levels.map(level => <Field key={level.id} label={level.name}>
        <select name={'level:' + level.id} defaultValue="">
          <option value="">{t('projects.migrationAutomatic')}</option>
          {levels.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
          <option value="none">{t('projects.migrationNoSecurityLevel')}</option>
        </select>
      </Field>)}
    </div>
  </details>;
}
