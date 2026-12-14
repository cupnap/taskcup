import {
  environmentSchema, epicStatusSchema, issueCreatorSchema, startDateSchema,
  type Issue,
} from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Avatar, Field, Input } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { issueFormText, patchIssue } from '../issues/api';
import { IssueDetail, IssueFieldEditor, type IssueFieldExtension } from '../issues/Fields';
import { colorOf, epicColors, epicNameOf, epicStatusLabels, EpicSwatch } from './values';

type ExtraProps = {issue: Issue; refresh: () => void};
type EditorField = 'startDate' | 'environment' | 'epicName' | 'epicColor' | 'epicStatus';

function ExtraField({issue, refresh, field}: ExtraProps & {field: EditorField}) {
  const {t, dateOnly} = useText();
  const name = `issue-extras.${field}` as const satisfies MessageKey;
  const label = t(name);
  const missing = t('issues.none');
  const initial = issue.extensions;
  const color = colorOf(issue);
  const status = epicStatusSchema.safeParse(initial?.epicStatus).data ?? null;
  const date = startDateSchema.safeParse(initial?.startDate).data ?? null;
  const nameOfEpic = epicNameOf(issue);
  const environment = environmentSchema.safeParse(initial?.environment).data ?? '';
  const current = {startDate: date, environment, epicName: nameOfEpic, epicColor: color, epicStatus: status};
  const editors = {
    startDate: <DateInput label={label} name="value" defaultValue={date ?? ''} />,
    environment: <Field label={label}><textarea name="value" defaultValue={environment} rows={4} maxLength={20000} /></Field>,
    epicName: <Input label={label} name="value" defaultValue={nameOfEpic ?? ''} maxLength={255} />,
    epicColor: <EpicColorInput name="value" value={color} />,
    epicStatus: <EpicStatusInput name="value" value={status} />,
  };
  const display = {
    startDate: date ? <time dateTime={date}>{dateOnly(date)}</time> : missing,
    environment: environment.length > 180
      ? <details><summary>{t('issue-extras.showEnvironment')}</summary><span className="issue-extras-environment">{environment}</span></details>
      : <span className="issue-extras-environment">{environment || missing}</span>,
    epicName: nameOfEpic ?? missing,
    epicColor: color ? <span className="issue-extras-color-value"><EpicSwatch value={color} />{color}</span> : missing,
    epicStatus: status ? <span className="issue-status" data-category={status}>{t(epicStatusLabels[status])}</span> : missing,
  };
  return (
    <IssueDetail message={name}>
      <IssueFieldEditor message={name} value={display[field]} editable={issue.actions.includes('issue.edit')}
        save={async (form) => {
          const value = issueFormText(form, 'value');
          const next = field === 'environment' ? value : value.trim() || null;
          if (next !== current[field]) await patchIssue(issue.key, {extensions: {[field]: next}});
          refresh();
        }}>
        {editors[field]}
      </IssueFieldEditor>
    </IssueDetail>
  );
}

export function EpicColorInput({name, value}: {name: string; value?: string | null}) {
  const {t} = useText();
  return (
    <Field label={t('issue-extras.epicColor')}>
      <select name={name} defaultValue={value ?? ''}>
        <option value="">{t('issues.none')}</option>
        {Object.entries(epicColors).map(([hex, message]) => <option key={hex} value={hex}>{t(message)}</option>)}
        {value && !Object.hasOwn(epicColors, value) && <option value={value}>{t('issue-extras.colorCustom')}</option>}
      </select>
    </Field>
  );
}

export function EpicStatusInput({name, value}: {name: string; value?: string | null}) {
  const {t} = useText();
  return (
    <Field label={t('issue-extras.epicStatus')}>
      <select name={name} defaultValue={value ?? ''}>
        <option value="">{t('issues.none')}</option>
        {Object.entries(epicStatusLabels).map(([key, message]) => <option key={key} value={key}>{t(message)}</option>)}
      </select>
    </Field>
  );
}

export default [
  {id: 'creator', order: 10, Component: function Creator({issue}) {
    const creator = issueCreatorSchema.safeParse(issue.extensions?.creator).data;
    return creator ? <IssueDetail message="issue-extras.creator">
      <span className="issue-person"><Avatar name={creator.name} />{creator.name}</span>
    </IssueDetail> : null;
  }},
  ...(['startDate', 'environment', 'epicName', 'epicColor', 'epicStatus'] as const).map((field, index) => ({
    id: field,
    order: 11 + index,
    Component: function SystemField(props: ExtraProps) {
      return field.startsWith('epic') && !props.issue.type.epic ? null : <ExtraField {...props} field={field} />;
    },
  })),
] satisfies IssueFieldExtension[];
