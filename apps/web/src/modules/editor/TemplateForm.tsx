import { useId, useState } from 'react';
import { checklistTemplateItemsMax, type ChecklistTemplate } from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Notice } from '../../ui/components';
import { useTask } from '../../ui/hooks';
import { EditorDialog } from './common';
import { readTemplate, splitItems, type DraftProblem, type TemplateDraft } from './template-form';

export function TemplateForm({title, current, close, submit}: {
  title: string; current?: ChecklistTemplate; close: () => void; submit: (draft: TemplateDraft) => Promise<void>;
}) {
  const {t} = useText();
  const task = useTask();
  const [name, setName] = useState(current?.name ?? '');
  const [text, setText] = useState(current?.items.join('\n') ?? '');
  const [problem, setProblem] = useState<DraftProblem>();
  const count = splitItems(text).length;
  const items = useId();
  return (
    <EditorDialog title={title} close={close} busy={task.busy}>
      <form className="stack editor-template-form" noValidate onSubmit={(event) => {
        event.preventDefault();
        const result = readTemplate(name, text);
        setProblem(result.problem);
        if (!result.problem) void task.run(() => submit(result.draft));
      }}>
        <Field label={t('editor.templateName')}>
          <input name="name" value={name} maxLength={120} required autoComplete="off"
            aria-invalid={problem?.key === 'editor.nameRequired' || undefined}
            onChange={(event) => setName(event.currentTarget.value)}/>
        </Field>
        <div className="field">
          <label htmlFor={items}>{t('editor.templateItems')}</label>
          <textarea id={items} name="items" value={text} rows={9} required spellCheck aria-describedby={items + '-hint'}
            aria-invalid={(!!problem && problem.key !== 'editor.nameRequired') || undefined}
            onChange={(event) => setText(event.currentTarget.value)}/>
          <div className="editor-items-meta">
            <small id={items + '-hint'}>{t('editor.templateItemsHint')}</small>
            <small className="editor-counter" data-over={count > checklistTemplateItemsMax || undefined} aria-live="polite">
              {t('editor.itemCount', {count: String(count), max: String(checklistTemplateItemsMax)})}
            </small>
          </div>
        </div>
        {problem && <p role="alert" className="notice error">{t(problem.key, problem.fields)}</p>}
        <Notice error={task.error}/>
        <div className="button-row editor-dialog-actions">
          <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
          <button className="btn primary" type="submit" disabled={task.busy}>{t('workspace.save')}</button>
        </div>
      </form>
    </EditorDialog>
  );
}
