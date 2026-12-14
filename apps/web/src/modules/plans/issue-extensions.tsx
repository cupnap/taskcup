import {planTargetDatesSchema} from '@taskcup/shared';
import {useText} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {issueFormText} from '../issues/api';
import type {IssueWebExtensions} from '../issues/extensions';

function CreateTargetDates({required}: {required?:boolean}) {
  const {t} = useText();
  return <div className="plans-form-grid">
    <DateInput label={t('plans.targetStart')} name="targetStart" required={required}/>
    <DateInput label={t('plans.targetEnd')} name="targetEnd" required={required}/>
  </div>;
}
export default {
  columns: (['start','end'] as const).map(key => ({
    id:key === 'start' ? 'targetStart' : 'targetEnd',
    label:key === 'start' ? 'plans.targetStart' : 'plans.targetEnd',
    Cell: function TargetDateCell({issue}) {
      const {dateOnly} = useText();
      const value = planTargetDatesSchema.safeParse(issue.extensions?.targetDates).data?.[key];
      return value ? <time dateTime={value}>{dateOnly(value)}</time> : null;
    },
  })),
  createFields: [{
    id:'targetDates', Field:CreateTargetDates,
    read: form => {
      const start = issueFormText(form,'targetStart') || undefined;
      const end = issueFormText(form,'targetEnd') || undefined;
      return start || end ? {start,end} : undefined;
    },
  }],
} satisfies IssueWebExtensions;
