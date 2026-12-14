import {goalIdSchema} from '@taskcup/shared';
import {projectPath} from '../issues/api';

export const goalsPath = (projectId: string) => projectPath(projectId) + '/goals';
export const goalPath = (projectId: string, goalId: string) => goalsPath(projectId) + '/' + encodeURIComponent(goalId);
export const projectUpdatesPath = (projectId: string) => projectPath(projectId) + '/status-updates';
export const goalOptionsPath = '/goals/options';
export const followedUpdatesPath = '/goals/home';
export const statusProjectDirectoryPath = '/goals/projects';
export const homeProjectEndpoint = '/goals/home-projects';
export const homeProjectDirectoryPath = '/status-updates/home-projects';
export const homeProjectPage = (id: string) => homeProjectDirectoryPath + '/' + encodeURIComponent(id);
export const scheduleEndpoint = '/admin/goals/schedule';

export function pastedGoalPath(value: string) {
  if (!value.startsWith('/') && !/^https?:\/\//i.test(value)) return null;
  let address: URL;
  try {
    address = new URL(value, window.location.origin);
  } catch {
    return null;
  }
  if (address.origin !== window.location.origin) return null;
  const path = /^\/projects\/([^/]+)\/goals\/([^/]+)\/?$/i.exec(address.pathname);
  if (!path) return null;
  const project = goalIdSchema.safeParse(path[1]);
  const goal = goalIdSchema.safeParse(path[2]);
  return project.success && goal.success ? goalPath(project.data, goal.data) : null;
}
