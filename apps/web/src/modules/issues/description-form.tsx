import {useState} from 'react';
import type {Issue, IssuePatch} from '@taskcup/shared';
import type {RequestError} from '../../client';
import {sameValue, savedDraftValue, type DraftValue} from '../../ui/editor';
import {AiDescriptionAssistant} from '../ai/DescriptionAssistant';
import {useChecklistTemplates, useReadyFieldRenderer} from '../editor/api';
import {attachmentUrl, uploadAttachment, useIssueMedia} from './api';
import {EditorSettingsStatus, useEditRenderer} from './editor-state';
import {IssueTextField} from './MentionEditor';

export function useIssueDescriptionForm(issue: Issue, enabled: boolean) {
  const renderer = useEditRenderer(useReadyFieldRenderer(enabled ? issue.projectId : '', 'description'));
  const initial = typeof renderer === 'string' ? savedDraftValue(issue.descriptionDocument, renderer, issue.description) : undefined;
  const [edit, setEdit] = useState<{initial: DraftValue; value: DraftValue; version: number}>();
  const version = edit?.version ?? issue.descriptionVersion;
  function setValue(value: DraftValue) {
    if (initial) setEdit(current => current ? {...current, value} : {initial, value, version: issue.descriptionVersion});
  }
  function patch(): Pick<IssuePatch, 'description' | 'descriptionVersion'> {
    if (!edit || sameValue(edit.value, edit.initial)) return {};
    return {description: edit.value.doc ?? edit.value.text, descriptionVersion: edit.version};
  }
  return {value: edit?.value ?? initial, error: typeof renderer === 'string' ? undefined : renderer, version, setValue, patch};
}

export function IssueDescriptionField({issue, label, value, error, onChange, onSubmit, required}: {
  issue: Issue;
  label: string;
  value?: DraftValue;
  error?: RequestError;
  onChange: (value: DraftValue) => void;
  onSubmit: () => void;
  required?: boolean;
}) {
  const [revision,setRevision]=useState(0);
  const media = useIssueMedia(issue.key, [issue.descriptionDocument], 0);
  const templates = useChecklistTemplates(issue.projectId);
  const attach = issue.actions.includes('issue.attach');
  if (!value) return <EditorSettingsStatus projectId={issue.projectId} error={error}/>;
  return (
    <div className="field">
      {value.doc && <span className="field-caption" aria-hidden="true">{label}</span>}
      <IssueTextField key={revision} autoFocus={revision>0} label={label} value={value} onChange={onChange} rows={4} people={issue.mentions} required={required}
        scope={{issueKey: issue.key, projectId: issue.projectId}} templates={templates}
        mediaName={media.name} mediaUrl={(id) => attachmentUrl(issue.key, id)}
        upload={attach ? (file) => uploadAttachment(issue.key, file) : undefined}
        uploadHint={attach ? undefined : 'issues.editor.uploadForbidden'} onSubmit={onSubmit} />
      <AiDescriptionAssistant issueKey={issue.key} renderer={value.doc?'rich':'plain'} value={value}
        replace={next=>{onChange(next);setRevision(version=>version+1);}}/>
    </div>
  );
}
