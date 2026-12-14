import type {WebFeature} from '../../feature';
import {GoalDetail, GoalsDirectory, ProjectGoals} from './Goals';
import {ProjectUpdates, StatusProjectDirectory, UpdatesHome} from './Updates';
import {HomeProjectDirectory, HomeProjectPage} from './HomeProjects';
import {GoalSchedulePage} from './Schedule';
import './style.css';

export default {
  pages: [
    {path: 'goals', element: <GoalsDirectory />},
    {path: 'status-updates', element: <UpdatesHome />},
    {path: 'status-updates/projects', element: <StatusProjectDirectory />},
    {path: 'status-updates/home-projects', element: <HomeProjectDirectory />},
    {path: 'status-updates/home-projects/:homeProjectId', element: <HomeProjectPage />},
    {path: 'admin/goals/schedule', element: <GoalSchedulePage />},
  ],
  navigation: [
    {to: '/goals', label: 'goals.title', icon: 'flag', order: 36},
    {to: '/status-updates', label: 'goals.updates', icon: 'broadcast', order: 37},
    {to: '/admin/goals/schedule', label: 'goals.schedule', icon: 'goalSchedule', order: 61, group: 'projects', permission: 'goals.schedule.manage'},
  ],
  projectPages: [
    {path: 'goals', contextPath: 'goals/context', label: 'goals.title', icon: 'bookmark', order: 55, permission: 'goals.view', element: <ProjectGoals />},
    {path: 'goals/:goalId', contextPath: 'goals/context', permission: 'goals.view', element: <GoalDetail />},
    {path: 'status-updates', contextPath: 'goals/context', label: 'goals.projectUpdates', icon: 'broadcast', order: 56, permission: 'goals.view', element: <ProjectUpdates />},
  ],
} satisfies WebFeature;
