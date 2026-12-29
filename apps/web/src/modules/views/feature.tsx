import type {WebFeature} from '../../feature';
import {YourWork} from './YourWork';
import {ProjectActivity} from './Activity';
import {CalendarView} from './Calendar';
import './navigation.css';

export default {
  pages: [{path: 'your-work', element: <YourWork />}],
  navigation: [{to: '/your-work', label: 'views.work', icon: 'home', order: 5, workspacePermission: 'views.personal.read'}],
  projectPages: [
    {path: 'calendar', label: 'views.calendar', icon: 'calendar', primary: true, order: 28, permission: 'issue.view', element: <CalendarView />},
    {path: 'activity', label: 'views.activity', icon: 'clock', order: 58, permission: 'issue.view', element: <ProjectActivity />},
  ],
} satisfies WebFeature;
