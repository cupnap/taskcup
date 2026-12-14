import { useText } from '../../i18n';
import { Input } from '../../ui/components';
import type { IssueWebExtensions } from '../issues/extensions';
import { pointsOf } from './issue-fields';

export default {
  columns: [{
    id: 'storyPoints',
    label: 'boards.storyPoints',
    Cell: function StoryPoints({issue}) {
      const {number} = useText();
      const value = pointsOf(issue);
      return value === null ? null : number(value);
    },
  }],
  createFields: [{
    id: 'storyPoints',
    Field: function StoryPointsInput() {
      const {t} = useText();
      return <Input name="storyPoints" label={t('boards.storyPoints')} type="number" min="0" step="any" />;
    },
    read: (form) => {
      const value = form.get('storyPoints');
      return typeof value === 'string' && value !== '' ? Number(value) : undefined;
    },
  }],
} satisfies IssueWebExtensions;
