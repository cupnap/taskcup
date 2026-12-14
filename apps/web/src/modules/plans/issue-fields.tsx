import {planTargetDatesSchema, type Issue} from '@taskcup/shared';
import {useRef} from 'react';
import {useText} from '../../i18n';
import {DateInput} from '../../ui/DateInput';
import {issueFormText, patchIssue} from '../issues/api';
import {IssueDetail, IssueFieldEditor, type IssueFieldExtension} from '../issues/Fields';

function TargetDateField({issue,refresh}: {issue:Issue;refresh:()=>void}) {
  const {t,dateOnly} = useText();
  const expected = planTargetDatesSchema.safeParse(issue.extensions?.targetDates).data ?? {start:null,end:null};
  const editBase = useRef(expected);
  const date = (value:string | null) => value ? dateOnly(value) : '—';
  return <IssueDetail message="plans.targetDates">
    <IssueFieldEditor message="plans.targetDates" editable={issue.actions.includes('issue.edit')} onOpen={() => {editBase.current = expected;}}
      value={expected.start || expected.end ? t('plans.dateRange',{start:date(expected.start),end:date(expected.end)}) : t('plans.noDates')}
      save={async form => {
        const start = issueFormText(form,'targetStart') || null;
        const end = issueFormText(form,'targetEnd') || null;
        if (start !== editBase.current.start || end !== editBase.current.end) {
          await patchIssue(issue.key,{extensions:{targetDates:{start,end,expected:editBase.current}}});
          refresh();
        }
      }}>
      <DateInput label={t('plans.targetStart')} name="targetStart" defaultValue={expected.start ?? undefined}/>
      <DateInput label={t('plans.targetEnd')} name="targetEnd" defaultValue={expected.end ?? undefined}/>
    </IssueFieldEditor>
  </IssueDetail>;
}

export default [{id:'targetDates',order:19,Component:TargetDateField}] satisfies IssueFieldExtension[];
