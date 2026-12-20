import {useState} from 'react';
import {createProjectTemplateSchema,updateProjectTemplateSchema,type Project,type ProjectTemplate,type ProjectTemplateManagement} from '@taskcup/shared';
import {command,send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {EmptyState, Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {ProjectTemplateAccess} from './project-template-access';

export function ProjectChoice({value, onChange, companyOnly, hint, exclude, label}: {
  value:string; onChange:(id:string) => void; companyOnly?:boolean; hint?:MessageKey; exclude?:string; label?:string;
}) {
  const {t} = useText();
  const {user, projectVersion} = useSession();
  const projects = usePages<Project>(user?.actions?.includes('project.settings.list') ? '/projects/settings' : '/projects',projectVersion);
  return <div className="project-paginated-picker">
    <Field label={label ?? t('projects.sourceProject')} hint={hint}>
      <select name="sourceProject" value={value} onChange={event => onChange(event.currentTarget.value)} required>
        <option value="">{t('projects.chooseProject')}</option>
        {projects.items.filter(project => !project.archived && project.id !== exclude &&
          (!companyOnly || project.management !== 'team')).map(project =>
          <option key={project.id} value={project.id}>{t('projects.projectChoiceLabel', {name:project.name,key:project.key})}</option>)}
      </select>
    </Field>
    {projects.hasMore && <button type="button" className="text-btn" onClick={projects.more} disabled={projects.busy}>{t('workspace.more')}</button>}
    <Notice error={projects.error} />
  </div>;
}

function useTemplateText() {
  const {lookup} = useText();
  return (item:ProjectTemplate, field:'name' | 'description') =>
    (item.builtIn ? lookup(`projects.${field === 'name' ? 'template' : 'templateDescription'}.${item.id}`) : undefined) ?? item[field];
}

export function TemplatePicker({selected, onChange, management}: {
  selected?:ProjectTemplate; onChange:(item:ProjectTemplate | undefined) => void; management:Project['management'];
}) {
  const {t} = useText();
  const text = useTemplateText();
  const list = usePages<ProjectTemplate>('/projects/templates');
  const options = list.items.filter(item => !item.management || item.management === management);
  return <div className="project-paginated-picker">
    <Field label={t('projects.template')} hintText={selected && text(selected,'description')}>
      <select value={selected?.id ?? ''} disabled={list.busy && !list.loaded}
        onChange={event => onChange(options.find(item => item.id === event.currentTarget.value))}>
        <option value="">{t('projects.blankTemplate')}</option>
        {(['software','business'] as const).map(type => <optgroup key={type} label={t(`projects.type.${type}`)}>
          {options.filter(item => item.type === type).map(item => <option key={item.id} value={item.id}>{text(item,'name')}</option>)}
        </optgroup>)}
      </select>
    </Field>
    {list.hasMore && <button type="button" className="text-btn" onClick={list.more} disabled={list.busy}>{t('workspace.more')}</button>}
    <Notice error={list.error} />
  </div>;
}

export function ProjectTemplates() {
  const {t} = useText();
  const text = useTemplateText();
  const {user} = useSession();
  const manage = user?.actions?.includes('projects.templates.manage');
  const [version, setVersion] = useState(0);
  const [editing, setEditing] = useState<string>();
  const list = usePages<ProjectTemplate>(manage ? '/projects/templates' : null, version);
  const task = useTask();
  const refresh = () => setVersion(value => value + 1);
  const [closed, setClosed] = useState<string[]>();
  const saved = (template?:ProjectTemplate) => {setEditing(undefined); setClosed(template?.closedFields); refresh();};
  const cancel = () => {setEditing(undefined); task.clear();};
  if (!manage) return <Notice error="FORBIDDEN" />;
  return <>
    <Title title={t('projects.templates')}>
      {!editing && <button className="btn primary" type="button" onClick={() => {task.clear(); setEditing('new');}}><Icon name="plus" />{t('projects.saveTemplate')}</button>}
    </Title>
    {editing === 'new' ? <TemplateEditor key="new" saved={saved} close={cancel} task={task} /> : editing &&
      <ExistingTemplateEditor key={editing} id={editing} saved={saved} close={cancel} task={task} />}
    <Notice {...task} /><Notice error={list.error} />
    {closed && <p className="notice" role="status">{t('customfields.closedInCopy',{fields:closed.join(', ')})}</p>}
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <div className="table-panel">
      <table className="project-admin-table"><thead><tr>
        <th scope="col">{t('projects.template')}</th><th scope="col">{t('projects.type')}</th>
        <th scope="col">{t('projects.management')}</th><th scope="col" />
      </tr></thead><tbody>{list.items.map(item => <tr key={item.id}>
        <td><strong>{text(item,'name')}</strong><small>{text(item,'description')}</small></td>
        <td>{t(`projects.type.${item.type}`)}</td>
        <td>{item.management && t(`projects.management.${item.management}`)}</td>
        <td>{item.builtIn ? t('projects.templateBuiltIn') : <div className="button-row">
          <button className="text-btn" type="button" disabled={task.busy} onClick={() => {task.clear(); setEditing(item.id);}}>{t('projects.editTemplate')}</button>
          <button className="text-btn danger" type="button" disabled={task.busy} onClick={() => {
            if (!window.confirm(t('projects.removeTemplateConfirm',{name:item.name}))) return;
            void task.run(async () => {
              await command('/projects/templates/' + encodeURIComponent(item.id),'DELETE');
              if (editing === item.id) setEditing(undefined);
              refresh();
            },'workspace.saved');
          }}>{t('projects.removeTemplate')}</button>
        </div>}</td>
      </tr>)}</tbody></table>
    </div> : <EmptyState icon="template" title={t('projects.templates')} hint={t('projects.saveTemplate')} />)}
    {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </>;
}

type Editor = {item?:ProjectTemplateManagement; saved:(template?:ProjectTemplate) => void; close:() => void; task:ReturnType<typeof useTask>};

function ExistingTemplateEditor({id,saved,close,task}: Omit<Editor,'item'> & {id:string}) {
  const {t} = useText();
  const detail = useResource<ProjectTemplateManagement>('/projects/templates/' + id);
  if (detail.error) return <div className="panel form-column">
    <Notice error={detail.error} /><div className="button-row">
      <button type="button" className="btn" onClick={detail.refresh}>{t('workspace.retry')}</button>
      <button type="button" className="btn" onClick={close}>{t('workspace.cancel')}</button>
    </div>
  </div>;
  return detail.data ? <TemplateEditor item={detail.data} saved={saved} close={close} task={task} /> : <Loading />;
}

function TemplateEditor({item,saved,close,task}: Editor) {
  const {t} = useText();
  const [sourceProjectId, setSource] = useState('');
  const [access,setAccess] = useState<ProjectTemplateManagement['access']>(item?.access ?? null);
  return <form className="panel form-column stack" onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const data = {name:values.get('name'),description:values.get('description'),access};
    void task.run(async () => {
      let created:ProjectTemplate|undefined;
      if (item) {
        const changes = {
          ...((item.name !== data.name) && {name:data.name}),
          ...((item.description !== data.description) && {description:data.description}),
          ...((JSON.stringify(item.access) !== JSON.stringify(access)) && {access}),
        };
        if (Object.keys(changes).length) await send('/projects/templates/' + item.id,'PATCH',updateProjectTemplateSchema,changes);
      } else created = await send<ProjectTemplate>('/projects/templates','POST',createProjectTemplateSchema,{...data,sourceProjectId});
      saved(created);
    },'workspace.saved');
  }}>
    <Input autoFocus name="name" label={t('projects.templateName')} maxLength={120} defaultValue={item?.name} required />
    <Field label={t('projects.description')}><textarea name="description" rows={3} maxLength={4000} defaultValue={item?.description} /></Field>
    {!item && <ProjectChoice value={sourceProjectId} onChange={setSource} />}
    <ProjectTemplateAccess access={access} change={setAccess} />
    <div className="button-row">
      <button className="btn primary" disabled={(!item && !sourceProjectId) || task.busy}>{t(item ? 'workspace.save' : 'projects.saveTemplate')}</button>
      <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}
