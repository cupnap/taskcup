import type {IssueWebExtensions} from '../issues/extensions';
import {GoalPicker, ListIssueGoals, goalChange, goalsOf, readGoalIds} from './IssueGoals';

export default {
  createFields: [{
    id: 'goals',
    Field: ({project}) => project.actions.includes('goals.view')
      ? <GoalPicker projectId={project.id} canCreate={project.actions.includes('goals.manage')} /> : null,
    read(form) {
      const selected = readGoalIds(form);
      return selected.length ? selected : undefined;
    },
  }],
  editFields: [{
    id: 'goals',
    visible: issue => issue.actions.includes('goals.view'),
    Field: ({issue}) => <GoalPicker projectId={issue.projectId} initial={goalsOf(issue)} canCreate={issue.actions.includes('goals.manage')} />,
    read: (form, issue) => goalChange(form, goalsOf(issue)),
  }],
  columns: [{id: 'goals', label: 'goals.field', Cell: ListIssueGoals}],
} satisfies IssueWebExtensions;
