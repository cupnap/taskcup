import { useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import {
  checklistTemplateInputSchema, checklistTemplateItemsMax, checklistTemplatePatchSchema, checklistTemplatesPerProject,
  type ChecklistTemplate, type Project,
} from '@taskcup/shared';
import { command, RequestError, send } from '../../client';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { Loading, Notice } from '../../ui/components';
import { usePages, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { checklistTemplatesCache, templatesPath } from './api';
import { EditorDialog, editorAccess, SettingsHeading } from './common';
import { TemplateForm } from './TemplateForm';

type Overlay = {kind: 'create'} | {kind: 'edit' | 'delete'; item: ChecklistTemplate};

export function TemplatesPage() {
  const {project} = useOutletContext<{project: Project}>();
  const access = editorAccess(project);
  if (!access.view) return <Notice error="FORBIDDEN"/>;
  return <Templates key={project.id} projectId={project.id} canWrite={access.write}/>;
}

function Templates({projectId, canWrite}: {projectId: string; canWrite: boolean}) {
  const {t} = useText();
  const path = templatesPath(projectId);
  const [version, setVersion] = useState(0);
  const [overlay, setOverlay] = useState<Overlay>();
  const list = usePages<ChecklistTemplate>(path, version);
  const reload = () => {
    setVersion((value) => value + 1);
    void checklistTemplatesCache.refresh(projectId);
  };
  useProjectEvents(projectId, (event) => {
    if (event.type === 'editor.templates.changed') setVersion((value) => value + 1);
  }, () => setVersion((value) => value + 1));
  const done = () => {
    setOverlay(undefined);
    reload();
  };
  return (
    <section className="editor-settings">
      <SettingsHeading title={t('editor.templates')} intro={t('editor.templatesIntro')}>
        {canWrite && (
          <button className="btn primary" type="button" onClick={() => setOverlay({kind: 'create'})}>
            <Icon name="plus"/>{t('editor.createTemplate')}
          </button>
        )}
      </SettingsHeading>
      <Notice error={list.error}/>
      {!list.loaded && !list.error && <Loading/>}
      {list.loaded && !list.items.length && <EmptyTemplates canWrite={canWrite} create={() => setOverlay({kind: 'create'})}/>}
      {list.items.length > 0 && (
        <TemplateList items={list.items} canWrite={canWrite} open={(kind, item) => setOverlay({kind, item})}/>
      )}
      {list.hasMore && <button className="btn more" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
      {list.loaded && (
        <p className="editor-note">{t('editor.limitHint', {
          max: checklistTemplatesPerProject, items: checklistTemplateItemsMax,
        })}</p>
      )}
      {canWrite && overlay?.kind === 'create' && (
        <TemplateForm title={t('editor.createTemplate')} close={() => setOverlay(undefined)}
          submit={(draft) => send<ChecklistTemplate>(path, 'POST', checklistTemplateInputSchema, draft).then(done)}/>
      )}
      {canWrite && overlay?.kind === 'edit' && (
        <TemplateForm title={t('editor.editTemplate')} current={overlay.item} close={() => setOverlay(undefined)}
          submit={(draft) => send<ChecklistTemplate>(path + '/' + overlay.item.id, 'PATCH', checklistTemplatePatchSchema, draft).then(done)}/>
      )}
      {canWrite && overlay?.kind === 'delete' && (
        <DeleteTemplate item={overlay.item} path={path + '/' + overlay.item.id} close={() => setOverlay(undefined)} deleted={done}/>
      )}
    </section>
  );
}

export function EmptyTemplates({canWrite, create}: {canWrite: boolean; create: () => void}) {
  const {t} = useText();
  return (
    <div className="empty editor-empty">
      <span className="editor-empty-icon"><Icon name="bookmark"/></span>
      <strong>{t('editor.emptyTemplates')}</strong>
      <p>{t('editor.emptyTemplatesHint')}</p>
      {canWrite && (
        <button className="btn" type="button" onClick={create}><Icon name="plus"/>{t('editor.createTemplate')}</button>
      )}
    </div>
  );
}

export function TemplateList({items, canWrite, open}: {
  items: ChecklistTemplate[]; canWrite: boolean; open: (kind: 'edit' | 'delete', item: ChecklistTemplate) => void;
}) {
  const {t} = useText();
  return (
    <ul className="panel editor-templates">
      {items.map((item) => (
        <li key={item.id} className="editor-template">
          <div className="editor-template-text">
            <div className="editor-template-title">
              <strong>{item.name}</strong>
              <span className="editor-template-count">{t('editor.itemsCount', {count: item.items.length})}</span>
            </div>
            <ul className="editor-template-preview">
              {item.items.slice(0, 3).map((line, index) => <li key={index}>{line}</li>)}
            </ul>
          </div>
          {canWrite && (
            <div className="button-row editor-template-tools">
              <button className="btn" type="button" aria-label={t('editor.editNamed', {name: item.name})}
                onClick={() => open('edit', item)}>{t('editor.edit')}</button>
              <button className="btn editor-danger" type="button" aria-label={t('editor.deleteNamed', {name: item.name})}
                onClick={() => open('delete', item)}>{t('editor.delete')}</button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function DeleteTemplate({item, path, close, deleted}: {item: ChecklistTemplate; path: string; close: () => void; deleted: () => void}) {
  const {t} = useText();
  const task = useTask();
  return (
    <EditorDialog title={t('editor.deleteTemplate')} close={close} busy={task.busy}>
      <div className="stack">
        <p>{t('editor.deletePrompt', {name: item.name})}</p>
        <Notice error={task.error}/>
        <div className="button-row editor-dialog-actions">
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
          <button className="btn editor-danger" type="button" disabled={task.busy} onClick={() => {
            void task.run(async () => {
              await command(path, 'DELETE').catch((error: unknown) => {
                if (!(error instanceof RequestError && error.status === 404)) throw error;
              });
              deleted();
            });
          }}>{t('editor.delete')}</button>
        </div>
      </div>
    </EditorDialog>
  );
}
