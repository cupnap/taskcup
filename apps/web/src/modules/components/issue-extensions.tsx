import type {IssueWebExtensions} from '../issues/extensions';
import {IssueComponentPicker, readComponentSelection} from './IssuePicker';

export default {
  createFields: [{
    id: 'components',
    Field: ({project}) => project.actions.includes('components.view') ?
      <IssueComponentPicker projectId={project.id} /> : null,
    read(form) {
      const selected = readComponentSelection(form);
      return selected.length ? selected : undefined;
    },
  }],
} satisfies IssueWebExtensions;
