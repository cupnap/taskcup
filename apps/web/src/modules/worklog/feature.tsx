import type {WebFeature} from '../../feature';
import {Timesheet} from './Timesheet';
import {WorklogSettingsPage} from './Settings';
import './style.css';

export default {
  pages: [
    {path: 'admin/time-tracking', element: <WorklogSettingsPage />},
    {path: 'worklog/timesheet', element: <Timesheet />},
  ],
  navigation: [
    {to: '/worklog/timesheet', label: 'worklog.timesheet', icon: 'clock', order: 35},
    {to: '/admin/time-tracking', label: 'worklog.title', icon: 'clock', order: 51, group: 'issues', permission: 'worklog.settings.manage'},
  ],
} satisfies WebFeature;
