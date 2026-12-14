import { statisticsFieldId, type DashboardWidget } from '@taskcup/shared';

type DateWidget = Extract<DashboardWidget, {kind: 'calendar' | 'timeSince'}>;
export const dashboardDateColumns = {
  created: 'i.created_at', updated: 'i.updated_at', resolved: 'i.resolved_at', due: 'i.due_date',
} as const;
export const dashboardDateFieldId = ({dateField}: DateWidget) => dateField && statisticsFieldId(dateField);

export function allowedDateTypes(field: string, projects: string) {
  return `SELECT t.id FROM issue_types t JOIN customfield_definitions d ON d.id=${field}::uuid
    WHERE t.project_id=ANY(${projects}::uuid[]) AND customfield_visible(d,t.project_id,t.id)`;
}
