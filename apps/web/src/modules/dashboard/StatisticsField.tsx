import { dashboardFields, dashboardFieldSchema, statisticsFieldId, type DashboardField, type QueryExportColumn } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Field } from '../../ui/components';

export const columnLabel = (field: QueryExportColumn): MessageKey => {
  if (field === 'number') return 'dashboard.issueNumber';
  if (field === 'key') return 'projects.key';
  return `issues.field.${field}`;
};


export function statisticsFieldLabel(t: ReturnType<typeof useText>['t'], field: DashboardField, fieldNames?: Record<string, string>) {
  return statisticsFieldId(field)
    ? fieldNames?.[field] ?? t('dashboard.customField')
    : t(columnLabel(field as QueryExportColumn));
}

export function StatisticsField({label, value, change, fieldNames}: {
  label: string;
  value: DashboardField;
  change: (field: DashboardField) => void;
  fieldNames: Record<string, string>;
}) {
  const {t} = useText();
  const custom = Object.entries(fieldNames).flatMap(([name, label]) => {
    const result = dashboardFieldSchema.safeParse(name);
    return result.success ? [{field: result.data, label}] : [];
  }).sort((a, b) => a.label.localeCompare(b.label));
  return (
    <Field label={label}>
      <select value={value} onChange={event => change(dashboardFieldSchema.parse(event.target.value))}>
        {dashboardFields.map(field => <option key={field} value={field}>{statisticsFieldLabel(t, field)}</option>)}
        {statisticsFieldId(value) && !custom.some(({field}) => field === value) &&
          <option value={value}>{t('dashboard.customField')}</option>}
        {custom.map(({field, label}) => <option key={field} value={field}>{label}</option>)}
      </select>
    </Field>
  );
}
