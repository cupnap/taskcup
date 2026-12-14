import type {Action, Project} from '@taskcup/shared';
import type {ComponentType} from 'react';
import type {MessageKey} from '../../i18n';

export type ReportPanelProps = {project: Project; boardId: string; revision: number};
type ReportPanel = {
  kind: string;
  label: MessageKey;
  permission?: Action;
} & ({projectScoped?:false; Component:ComponentType<ReportPanelProps>} |
  {projectScoped:true; Component:ComponentType<Pick<ReportPanelProps,'project'|'revision'>>});
const modules = import.meta.glob<{default: readonly ReportPanel[]}>('../*/report-extensions.ts', {eager: true});
export const reportExtensions = Object.values(modules).flatMap(module => module.default);
