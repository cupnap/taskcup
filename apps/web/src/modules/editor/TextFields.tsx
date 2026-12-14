import { useId, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import {
  editorFieldSchema, editorRendererSchema, editorSettingsPatchSchema,
  type EditorField, type EditorRenderer, type EditorSettings, type Project,
} from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useProjectEvents } from '../../realtime';
import { Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { editorSettingsCache, settingsPath } from './api';
import { editorAccess, SettingsHeading } from './common';

export function TextFieldsPage() {
  const {project} = useOutletContext<{project: Project}>();
  const access = editorAccess(project);
  if (!access.view) return <Notice error="FORBIDDEN"/>;
  return <TextFields key={project.id} projectId={project.id} canWrite={access.write}/>;
}

function TextFields({projectId, canWrite}: {projectId: string; canWrite: boolean}) {
  const {t} = useText();
  const path = settingsPath(projectId);
  const current = useResource<EditorSettings>(path);
  useProjectEvents(projectId, (event) => {
    if (event.type === 'editor.settings.changed') current.refresh();
  }, current.refresh);
  return (
    <section className="editor-settings">
      <SettingsHeading title={t('editor.textFields')} intro={t('editor.textFieldsIntro')}/>
      <Notice error={current.error}/>
      {!current.data && !current.error && <Loading/>}
      {current.data && (
        <RendererForm saved={current.data} path={path} canWrite={canWrite}
          stored={(value) => {
            editorSettingsCache.set(projectId, value);
            current.refresh();
          }}/>
      )}
    </section>
  );
}

export function RendererForm({saved, path, canWrite, stored}: {
  saved: EditorSettings; path: string; canWrite: boolean; stored: (value: EditorSettings) => void;
}) {
  const {t} = useText();
  const task = useTask();
  const warningId = useId();
  const [overrides, setOverrides] = useState<Partial<EditorSettings['renderers']>>({});
  const [confirmed, setConfirmed] = useState('');
  const draft = {...saved.renderers, ...overrides};
  const changed = editorFieldSchema.options.filter((field) => draft[field] !== saved.renderers[field]);
  const losingFormatting = changed.filter(field => draft[field] === 'plain').join(',');
  const needsConfirmation = Boolean(losingFormatting && confirmed !== losingFormatting);
  const reset = () => {
    setOverrides({});
    setConfirmed('');
  };
  return (
    <form className="panel editor-renderers" onSubmit={(event) => {
      event.preventDefault();
      if (!canWrite || task.busy || !changed.length || needsConfirmation) return;
      const renderers = Object.fromEntries(changed.map((field) => [field, draft[field]]));
      void task.run(async () => {
        stored(await send<EditorSettings>(path, 'PATCH', editorSettingsPatchSchema, {renderers, ...(losingFormatting && {confirmLoss: true})}));
        reset();
      }, 'workspace.saved');
    }}>
      {!canWrite && <p className="muted editor-readonly"><Icon name="lock"/>{t('editor.readOnly')}</p>}
      {editorFieldSchema.options.map((field) => (
        <RendererChoice key={field} field={field} value={draft[field]} disabled={!canWrite || task.busy}
          change={(value) => {
            setConfirmed('');
            setOverrides((old) => ({...old, [field]: value}));
          }}/>
      ))}
      {canWrite && losingFormatting && (
        <div className="editor-renderer-warning">
          <p id={warningId} role="status">{t('editor.rendererWarning')}</p>
          <label>
            <input type="checkbox" aria-describedby={warningId} checked={!needsConfirmation} disabled={task.busy}
              onChange={(event) => setConfirmed(event.target.checked ? losingFormatting : '')}/>
            {t('editor.rendererConfirm')}
          </label>
        </div>
      )}
      <Notice error={task.error} success={changed.length ? undefined : task.success}/>
      {canWrite && (
        <div className="button-row editor-actions">
          <button className="btn primary" type="submit" disabled={!changed.length || needsConfirmation || task.busy}>{t('workspace.save')}</button>
          {changed.length > 0 && (
            <button className="btn" type="button" disabled={task.busy} onClick={reset}>{t('workspace.cancel')}</button>
          )}
        </div>
      )}
    </form>
  );
}

function RendererChoice({field, value, disabled, change}: {
  field: EditorField; value: EditorRenderer; disabled: boolean; change: (value: EditorRenderer) => void;
}) {
  const {t} = useText();
  return (
    <fieldset className="editor-renderer" disabled={disabled}>
      <legend>{t(`editor.field.${field}`)}</legend>
      <div className="editor-options">
        {editorRendererSchema.options.map((renderer) => (
          <label key={renderer} className="editor-option" data-checked={value === renderer || undefined}>
            <input type="radio" name={field} value={renderer} checked={value === renderer} onChange={() => change(renderer)}/>
            <span className="editor-option-text">
              <strong>
                {t(`editor.renderer.${renderer}`)}
                {renderer === 'rich' && <span className="editor-default">{t('editor.recommended')}</span>}
              </strong>
              <small>{t(`editor.renderer.${renderer}Hint`)}</small>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}
