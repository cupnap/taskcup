import type {Issue} from '@taskcup/shared';
import {Detail, type IssueFieldExtension} from '../issues/Fields';
import {CategoryEditor, issueCategory} from './issue-extensions';

function IssueCategoryField({issue, refresh}: {issue: Issue; refresh: () => void}) {
  if (!issue.actions.includes('categories.view') && !issueCategory(issue)) return null;
  return <Detail message="categories.field">
    <CategoryEditor issue={issue} saved={refresh} editable={issue.actions.includes('issue.edit')} />
  </Detail>;
}

export default [{id: 'category', Component: IssueCategoryField}] satisfies IssueFieldExtension[];
