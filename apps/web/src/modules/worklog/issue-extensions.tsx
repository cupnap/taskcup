import {useText} from '../../i18n';
import {Input} from '../../ui/components';
import {issueFormText} from '../issues/api';
import type {IssueWebExtensions} from '../issues/extensions';
import {TimeTrackingPanel} from './IssueTimeTracking';
import {durationInput, useWorklogSettings} from './presentation';
import './style.css';

function EstimateField() {
  const {t} = useText();
  const {data: settings} = useWorklogSettings();
  if (!settings?.enabled) return null;
  return <Input name="originalEstimate" label={t('worklog.originalEstimate')} maxLength={120} hint="worklog.durationHint" />;
}

export default {
  createFields: [{
    id: 'originalEstimate',
    Field: EstimateField,
    read: form => durationInput(issueFormText(form, 'originalEstimate')) || undefined,
  }],
  detailFields: [{id: 'worklog.timeTracking', Field: TimeTrackingPanel, order: 10, retainOnRefresh: true}],
} satisfies IssueWebExtensions;
