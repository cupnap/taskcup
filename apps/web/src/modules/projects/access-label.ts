import type {Project} from '@taskcup/shared';
import type {MessageKey} from '../../i18n';

export function projectAccessLabel({role, actions}: Pick<Project, 'role' | 'actions'>): MessageKey {
  if (role) return `projects.role.${role}`;
  return actions.includes('project.view') ? 'projects.schemeAccess' : 'projects.recovery';
}
