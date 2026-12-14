import type {ComponentPage} from '@taskcup/shared';
import {projectPath} from '../issues/api';

export const componentPath = (projectId: string) => projectPath(projectId) + '/components';
export function componentList(path: string, state: ComponentPage['state'], q = '') {
  const params = new URLSearchParams({state});
  if (q) params.set('q', q);
  return path + '?' + params;
}
