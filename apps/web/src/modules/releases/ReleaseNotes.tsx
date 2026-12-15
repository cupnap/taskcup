import { useState } from 'react';
import { releaseNotesQuerySchema, type ReleaseNotes as Notes } from '@taskcup/shared';
import {useDemoMode} from '../demo/Demo';
import { useText } from '../../i18n';
import { Field, Loading, Notice } from '../../ui/components';
import { useResource } from '../../ui/hooks';
import {AiReleaseDraft} from '../ai/ReleaseDraft';
import { IssueDialog } from '../issues/common';

export function ReleaseNotes({endpoint,projectId,versionId,close}: {endpoint:string;projectId:string;versionId:string;close:()=>void}) {
  const {t} = useText();
  const demo = useDemoMode();
  const [format, setFormat] = useState<Notes['format']>('text');
  const notes = useResource<Notes>(endpoint + '/notes?' + new URLSearchParams({format}));
  function save() {
    if (!notes.data) return;
    const html = notes.data.format === 'html';
    const url = URL.createObjectURL(new Blob([notes.data.content], {
      type: html ? 'text/html;charset=utf-8' : 'text/plain;charset=utf-8',
    }));
    const download = document.createElement('a');
    download.href = url;
    download.download = html ? 'release-notes.html' : 'release-notes.txt';
    download.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <IssueDialog title={t('releases.notes')} close={close}>
      <div className="stack">
        <Field label={t('releases.noteFormat')}>
          <select data-initial-focus value={format} onChange={event => setFormat(releaseNotesQuerySchema.shape.format.parse(event.target.value))}>
            <option value="text">{t('releases.text')}</option>
            <option value="html">{t('releases.html')}</option>
          </select>
        </Field>
        <Notice error={notes.error} />
        {!notes.data && !notes.error && <Loading />}
        {notes.data && <textarea aria-label={t('releases.notes')} value={notes.data.content}
          className="release-notes-preview" readOnly rows={12} />}
        {!demo && <AiReleaseDraft projectId={projectId} versionId={versionId}/>}
        <div className="button-row">
          <button className="btn primary" type="button" disabled={!notes.data} onClick={save}>{t('releases.saveNotes')}</button>
          <button className="btn" type="button" onClick={close}>{t('issues.close')}</button>
        </div>
      </div>
    </IssueDialog>
  );
}
