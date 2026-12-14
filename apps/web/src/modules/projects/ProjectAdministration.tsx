import {useState} from 'react';
import {useSession} from '../../session';
import {useText} from '../../i18n';
import {command,send} from '../../client';
import {EmptyState, Field, Input, Loading, Notice, ProjectMark, Title} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {projectCategoryCreateSchema,projectCategoryPatchSchema,type Project,type ProjectCategory} from '@taskcup/shared';

const path = '/projects/categories';

export function ProjectCategories() {
  const {t} = useText();
  const {user, refreshProjects} = useSession();
  const manage = user?.actions?.includes('projects.categories.manage');
  const [version, setVersion] = useState(0);
  const [editing, setEditing] = useState<ProjectCategory | 'new'>();
  const list = usePages<ProjectCategory>(manage ? path : null, version);
  const task = useTask();
  if (!manage) return <Notice error="FORBIDDEN" />;
  const category = editing === 'new' ? undefined : editing;
  function refresh() {setVersion(value => value + 1); refreshProjects();}
  return <>
    <Title title={t('projects.categories')}>
      {!editing && <button className="btn primary" type="button" onClick={() => {task.clear(); setEditing('new');}}>
        <Icon name="plus" />{t('projects.createCategory')}
      </button>}
    </Title>
    {editing && <form className="panel form-column stack" key={category?.id ?? 'new'} onSubmit={event => {
      event.preventDefault();
      const values = Object.fromEntries(new FormData(event.currentTarget));
      void task.run(async () => {
        if (category) await send(path + '/' + category.id,'PATCH',projectCategoryPatchSchema,values);
        else await send(path,'POST',projectCategoryCreateSchema,values);
        setEditing(undefined);
        refresh();
      },'workspace.saved');
    }}>
      <Input autoFocus name="name" label={t('projects.categoryName')} defaultValue={category?.name} maxLength={120} required />
      <Field label={t('projects.description')}><textarea name="description" defaultValue={category?.description} maxLength={4000} rows={3} /></Field>
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>{t(category ? 'workspace.save' : 'projects.createCategory')}</button>
        <button className="btn" type="button" disabled={task.busy} onClick={() => {setEditing(undefined); task.clear();}}>{t('workspace.cancel')}</button>
      </div>
    </form>}
    <Notice {...task} /><Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <div className="table-panel">
      <table className="project-admin-table">
        <thead><tr><th scope="col">{t('projects.category')}</th><th scope="col">{t('projects.description')}</th><th scope="col" /></tr></thead>
        <tbody>{list.items.map(item => <tr key={item.id}>
          <td><strong>{item.name}</strong></td><td>{item.description || t('projects.noDescription')}</td>
          <td><div className="button-row">
            <button type="button" className="text-btn" disabled={task.busy} onClick={() => {task.clear(); setEditing(item);}}>{t('projects.editCategory')}</button>
            <button type="button" className="text-btn danger" disabled={task.busy} onClick={() => {
              if (!window.confirm(t('projects.removeCategoryConfirm',{name:item.name}))) return;
              void task.run(async () => {
                await command(path + '/' + item.id,'DELETE');
                if (category?.id === item.id) setEditing(undefined);
                refresh();
              },'workspace.saved');
            }}>{t('projects.removeCategory')}</button>
          </div></td>
        </tr>)}</tbody>
      </table>
    </div> : <EmptyState icon="bookmark" title={t('projects.noCategories')} hint={t('projects.noCategoriesHelp')} />)}
    {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </>;
}

export function ProjectTrash() {
  const {t,date} = useText();
  const {user, projectVersion, refreshProjects} = useSession();
  const canList = user?.actions?.includes('projects.trash.view');
  const restore = user?.actions?.includes('projects.trash');
  const list = usePages<Project>(canList ? '/projects/trash' : null,projectVersion);
  const task = useTask();
  if (!canList) return <Notice error="FORBIDDEN" />;
  return <>
    <Title title={t('projects.trash')} />
    <p className="muted project-page-help">{t('projects.trashHelp')}</p>
    <Notice {...task} /><Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <div className="table-panel">
      <table className="project-admin-table project-trash-table"><thead><tr>
        <th scope="col">{t('projects.project')}</th><th scope="col">{t('projects.key')}</th>
        <th scope="col">{t('projects.trashedAt')}</th><th scope="col">{t('projects.purgeAt')}</th>{restore && <th scope="col" />}
      </tr></thead><tbody>{list.items.map(item => <tr key={item.id}>
        <td><span className="project-cell"><ProjectMark value={item.key} avatar={item.avatar} /><strong>{item.name}</strong></span></td>
        <td><code>{item.key}</code></td>
        <td className="project-trash-date">{item.trashedAt && <>
          <span className="project-trash-date-label">{t('projects.trashedAtLabel')}</span>{' '}
          <time dateTime={item.trashedAt}>{date(item.trashedAt)}</time>
        </>}{item.trashedByName && <small>{item.trashedByName}</small>}</td>
        <td className="project-trash-date">{item.purgeAt && <>
          <span className="project-trash-date-label">{t('projects.purgeAtLabel')}</span>{' '}
          <time dateTime={item.purgeAt}>{date(item.purgeAt)}</time>
        </>}</td>
        {restore && <td>{item.purgeScheduled ? <span className="muted">{t('projects.purgeScheduled')}</span> : <div className="button-row">
          <button type="button" className="btn" disabled={task.busy} onClick={() => void task.run(async () => {
            await command('/projects/' + item.id + '/trash','DELETE');
            refreshProjects();
          },'projects.restored')}>{t('projects.restore')}</button>
          <button type="button" className="text-btn danger" disabled={task.busy} onClick={() => {
            if (!window.confirm(t('projects.purgeConfirm',{name:item.name}))) return;
            void task.run(async () => {
              await command('/projects/' + item.id + '/trash/purge','POST',{confirm:true});
              refreshProjects();
            },'projects.purgeScheduled');
          }}>{t('projects.purge')}</button>
        </div>}</td>}
      </tr>)}</tbody></table>
    </div> : <EmptyState icon="archive" title={t('projects.noTrashed')} hint={t('projects.noTrashedHelp')} />)}
    {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
  </>;
}
