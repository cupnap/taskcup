import type { WebFeature } from '../../feature';
import { Dashboards } from './Dashboards';
import { dashboardAdministrationPath } from './api';
import './style.css';

export default {
  pages: [
    { path: 'dashboards', element: <Dashboards /> },
    { path: 'dashboards/:dashboardId', element: <Dashboards /> },
    { path: 'admin/dashboards/system', element: <Dashboards administration /> },
  ],
  navigation: [
    { to: '/dashboards', label: 'dashboard.title', order: 15, icon: 'dashboard' },
    { to: dashboardAdministrationPath, label: 'dashboard.system', permission: 'dashboard.system.manage', group: 'system', order: 86, icon: 'dashboard' },
  ],
} satisfies WebFeature;
