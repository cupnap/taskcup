import {useState} from 'react';
import type {EditorRenderer} from '@taskcup/shared';
import type {RequestError} from '../../client';
import {useText} from '../../i18n';
import {Notice} from '../../ui/components';
import {editorSettingsCache} from '../editor/api';

export function EditorSettingsStatus({projectId, error}: {projectId: string; error?: RequestError}) {
  const {t} = useText();
  if (!error) return <p role="status" className="loading">{t('issues.editor.loading')}</p>;
  return <div>
    <Notice error={error.code}/>
    <button className="btn" type="button" onClick={() => void editorSettingsCache.refresh(projectId)}>
      {t('issues.editor.retrySettings')}
    </button>
  </div>;
}

export function useEditRenderer(renderer: EditorRenderer | RequestError | undefined, active = true) {
  const [selected, select] = useState<EditorRenderer>();
  const next = active ? selected ?? (typeof renderer === 'string' ? renderer : undefined) : undefined;
  if (next !== selected) select(next);
  return next ?? renderer;
}
