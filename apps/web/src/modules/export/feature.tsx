import type {WebFeature} from '../../feature';
import {ExportJobsPage} from './Jobs';
import {ExportSettingsPage} from './Settings';

export default {
  pages: [
    {path: 'admin/export', element: <ExportSettingsPage />},
    {path: 'exports', element: <ExportJobsPage />},
  ],
  navigation: [{
    to: '/admin/export', label: 'export.title', icon: 'download', order: 86, group: 'system', permission: 'export.manage',
  }],
} satisfies WebFeature;
