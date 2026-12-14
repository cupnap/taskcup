import { useText } from '../../../i18n';
import type { IssueWebExtensions } from '../extensions';

export default {
  columns: [{
    id: 'receiving',
    label: 'issues.field.project',
    defaultVisible: true,
    Cell: ({issue}) => {
      const receiving = issue.extensions?.receiving as {reference?: string} | undefined;
      return <span>{receiving?.reference}</span>;
    },
  }],
  createFields: [{
    id: 'receiving',
    Field: () => {
      const {t} = useText();
      return <label>{t('issues.fixtureReceiving')}<input name="receiving" /></label>;
    },
    read: (form) => ({reference: form.get('receiving')}),
  }],
} satisfies IssueWebExtensions;
