import {issueComponentSchema, type Issue} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Detail, Editor, type IssueFieldExtension} from '../issues/Fields';
import {patchIssue} from '../issues/api';
import {ComponentChips, IssueComponentPicker, readComponentSelection} from './IssuePicker';

function IssueComponents({issue, refresh}: {issue: Issue; refresh: () => void}) {
  const {t} = useText();
  const parsed = issueComponentSchema.array().safeParse(issue.extensions?.components);
  const items = parsed.success ? parsed.data : [];
  if (!issue.actions.includes('components.view') && !items.length) return null;
  return <Detail message="components.field">
    <Editor message="components.field" value={items.length ? <ComponentChips items={items} /> : t('issues.none')}
      editable={issue.actions.includes('issue.edit') && issue.actions.includes('components.view')}
      save={async data => {
        await patchIssue(issue.key, {extensions: {components: readComponentSelection(data)}});
        refresh();
      }}>
      <IssueComponentPicker projectId={issue.projectId} initial={items} initiallyOpen />
    </Editor>
  </Detail>;
}

export default [{id: 'components', Component: IssueComponents}] satisfies IssueFieldExtension[];
