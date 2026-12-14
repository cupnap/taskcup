import {useState} from 'react';
import {useOutletContext} from 'react-router-dom';
import {createProjectWorkTypeSchema,defaultProjectWorkTypeSchema,updateProjectWorkTypeSchema,type ProjectWorkType} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Badge,EmptyState,Field,Input,Loading,Notice} from '../../ui/components';
import {usePages,useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {MigrationProgress,useMigrationLocation} from '../issue-config/Migration';
import type {ProjectContext} from './Detail';

type Editing = {kind:'create'} | {kind:'edit' | 'remove'; type:ProjectWorkType};
const levels = createProjectWorkTypeSchema.shape.level.options;

export function ProjectWorkTypes() {
  const {t,number} = useText();
  const {project,base,refresh} = useOutletContext<ProjectContext>();
  const {projectVersion} = useSession();
  const [editing,setEditing] = useState<Editing>();
  const [revision,revise] = useState(0);
  const {migrationId,track} = useMigrationLocation();
  const task = useTask();
  const active = project.management === 'team';
  const write = project.actions.includes('project.update');
  const path = base + '/work-types';
  const list = usePages<ProjectWorkType>(active ? path : null,projectVersion + revision);
  if (!active) return <Notice error="NOT_FOUND" />;
  const selected = editing && 'type' in editing ? editing.type : undefined;
  function saved() {setEditing(undefined); refresh();}
  function cancel() {setEditing(undefined); task.clear();}
  return <div className="form-column">
    <div className="project-section-title">
      <h2 className="section-heading">{t('projects.workTypes')}</h2>
      {write && !editing && <button type="button" className="btn" onClick={() => {task.clear(); setEditing({kind:'create'});}}>
        <Icon name="plus" />{t('projects.addWorkType')}
      </button>}
    </div>
    {migrationId && write && <MigrationProgress key={migrationId} id={migrationId} path={path + '/migrations/' + migrationId} retryable={false}
      dismiss={() => track()} onComplete={() => revise(value => value + 1)} />}
    {write && editing && editing.kind !== 'remove' && <form className="panel stack" key={selected?.id ?? 'new'} onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const data = {name:values.get('name'),description:values.get('description'),
        icon:values.get('icon') || null,position:values.get('position') ? Number(values.get('position')) : undefined};
      void task.run(async () => {
        if (selected) await send(path + '/' + selected.id,'PATCH',updateProjectWorkTypeSchema,{...data,version:selected.version});
        else await send(path,'POST',createProjectWorkTypeSchema,{...data,level:values.get('level')});
        saved();
      },'workspace.saved');
    }}>
      <Input name="name" label={t('projects.workTypeName')} autoFocus defaultValue={selected?.name} maxLength={120} required />
      <Field label={t('projects.description')}><textarea name="description" defaultValue={selected?.description} rows={3} maxLength={4000} /></Field>
      <div className="project-type-fields">
        <Field label={t('projects.workTypeLevel')}>
          <select name="level" disabled={!!selected} defaultValue={selected?.level ?? 'standard'}>
            {levels.map(level => <option key={level} value={level}>{t(`projects.workTypeLevel.${level}`)}</option>)}
          </select>
        </Field>
        <Input name="icon" label={t('projects.workTypeIcon')} defaultValue={selected?.icon ?? ''} maxLength={32} pattern="[a-z][a-z0-9\-]*" />
        <Input name="position" type="number" label={t('projects.workTypePosition')} defaultValue={selected ? String(selected.position) : ''} min={1} max={150} />
      </div>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{t(selected ? 'workspace.save' : 'projects.addWorkType')}</button>
        <button type="button" className="btn" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
      </div>
    </form>}
    {write && editing?.kind === 'remove' && <form className="panel stack" key={selected?.id} onSubmit={event => {
      event.preventDefault();
      const removed = editing.type;
      if (!window.confirm(t('projects.removeWorkTypeConfirm',{name:removed.name}))) return;
      const replacement = new FormData(event.currentTarget).get('replacementId');
      const query = typeof replacement === 'string' && replacement ? '?' + new URLSearchParams({replacementId:replacement}) : '';
      void task.run(async () => {
        const result = await command<{migrationId?:string}>(path + '/' + removed.id + query,'DELETE');
        if (result?.migrationId) track(result.migrationId);
        saved();
      },'workspace.saved');
    }}>
      <h3>{t('projects.removeWorkTypeName',{name:editing.type.name})}</h3>
      <Field label={t('projects.workTypeReplacement')} hint="projects.workTypeReplacementHelp">
        <select name="replacementId" defaultValue="">
          <option value="">{t('projects.noReplacement')}</option>
          {list.items.filter(item => item.id !== editing.type.id && item.level === editing.type.level).map(item =>
            <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
      </Field>
      {list.hasMore && <button className="text-btn" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
      <div className="button-row">
        <button className="btn danger" disabled={task.busy}>{t('projects.removeWorkType')}</button>
        <button type="button" className="btn" disabled={task.busy} onClick={cancel}>{t('workspace.cancel')}</button>
      </div>
    </form>}
    <Notice {...task} /><Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <div className="table-panel"><table className="project-admin-table project-work-types">
      <thead><tr><th scope="col">{t('projects.workTypeName')}</th><th scope="col">{t('projects.workTypeLevel')}</th>
        <th scope="col">{t('projects.workTypePosition')}</th>{write && <th scope="col" />}</tr></thead>
      <tbody>{list.items.map(type => <tr key={type.id}>
        <td><strong>{type.name}</strong>{type.isDefault && <Badge variant="neutral" text={t('projects.defaultWorkType')} />}{type.description && <small>{type.description}</small>}</td>
        <td>{t(`projects.workTypeLevel.${type.level}`)}</td><td>{number(type.position)}</td>
        {write && <td><div className="button-row">
          <button type="button" className="text-btn" disabled={task.busy} onClick={() => {task.clear(); setEditing({kind:'edit',type});}}>{t('projects.editWorkType')}</button>
          {!type.isDefault && type.level !== 'subtask' && <button type="button" className="text-btn" disabled={task.busy} onClick={() => void task.run(async () => {
            await send(path + '/default','PUT',defaultProjectWorkTypeSchema,{typeId:type.id});
            saved();
          },'workspace.saved')}>{t('projects.setDefaultWorkType')}</button>}
          <button type="button" className="text-btn danger" disabled={task.busy} onClick={() => {task.clear(); setEditing({kind:'remove',type});}}>{t('projects.removeWorkType')}</button>
        </div></td>}
      </tr>)}</tbody>
    </table></div> : <EmptyState icon="typeScreens" title={t('projects.noWorkTypes')} hint={t('projects.addWorkType')} />)}
    {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </div>;
}
