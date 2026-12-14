import {
  environmentSchema, epicStatusSchema, issueCreatorSchema, startDateSchema, type IssueOptions,
} from '@taskcup/shared';
import { useText } from '../../i18n';
import { Field, Input } from '../../ui/components';
import { DateInput } from '../../ui/DateInput';
import { issueFormText } from '../issues/api';
import type { IssueWebExtensions } from '../issues/extensions';
import { EpicColorInput, EpicStatusInput } from './issue-fields';
import { colorOf, epicNameOf, epicStatusLabels, EpicSwatch, FlagIndicator, isFlagged } from './values';

const emptyOmitted = (id: string) => (form: FormData) => issueFormText(form, id).trim() || undefined;
const isEpic = ({options, typeId}: {options: IssueOptions; typeId: string}) => {
  return options.types.some((type) => type.id === typeId && type.epic);
};

export default {
  columns: [
    {id: 'creator', label: 'issue-extras.creator', Cell: ({issue}) => issueCreatorSchema.safeParse(issue.extensions?.creator).data?.name ?? null},
    {id: 'startDate', label: 'issue-extras.startDate', Cell: function DateCell({issue}) {
      const {dateOnly} = useText();
      const date = startDateSchema.safeParse(issue.extensions?.startDate).data;
      return date ? <time dateTime={date}>{dateOnly(date)}</time> : null;
    }},
    {id: 'environment', label: 'issue-extras.environment', Cell: ({issue}) => {
      const value = environmentSchema.safeParse(issue.extensions?.environment).data;
      return value ? <span className="issue-extras-cell" title={value}>{value}</span> : null;
    }},
    {id: 'flagged', label: 'issue-extras.flagged', Cell: ({issue}) => isFlagged(issue) ? <FlagIndicator /> : null},
    {id: 'epicName', label: 'issue-extras.epicName', Cell: ({issue}) => epicNameOf(issue)},
    {id: 'epicColor', label: 'issue-extras.epicColor', Cell: ({issue}) => {
      const color = colorOf(issue);
      return color ? <span className="issue-extras-color-value"><EpicSwatch value={color} />{color}</span> : null;
    }},
    {id: 'epicStatus', label: 'issue-extras.epicStatus', Cell: function EpicStatus({issue}) {
      const {t} = useText();
      const status = epicStatusSchema.safeParse(issue.extensions?.epicStatus).data;
      return status ? t(epicStatusLabels[status]) : null;
    }},
  ],
  createFields: [
    {id: 'startDate', Field: function StartDateInput() {
      const {t} = useText();
      return <DateInput name="startDate" label={t('issue-extras.startDate')} />;
    }, read: emptyOmitted('startDate')},
    {id: 'environment', Field: function EnvironmentInput() {
      const {t} = useText();
      return <Field label={t('issue-extras.environment')}><textarea name="environment" rows={2} maxLength={20000} /></Field>;
    }, read: (form) => issueFormText(form, 'environment') || undefined},
    {id: 'epicName', Field: function EpicNameInput(props) {
      const {t} = useText();
      return isEpic(props) ? <Input name="epicName" label={t('issue-extras.epicName')} maxLength={255} /> : null;
    }, read: emptyOmitted('epicName')},
    {id: 'epicColor', Field: (props) => isEpic(props) ? <EpicColorInput name="epicColor" /> : null, read: emptyOmitted('epicColor')},
    {id: 'epicStatus', Field: (props) => isEpic(props) ? <EpicStatusInput name="epicStatus" /> : null, read: emptyOmitted('epicStatus')},
  ],
} satisfies IssueWebExtensions;
