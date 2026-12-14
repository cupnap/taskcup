import type {WebFeature} from '../../feature';
import {ProjectImportPage, SystemImportPage} from './Page';
import './style.css';

export default {
  projectPages: [{
    path: 'settings/import', label: 'import.title', permission: 'import.project',
    icon: 'importData', order: 96, settingsNavigation: true, element: <ProjectImportPage />,
  }],
  pages: [{path: 'admin/import', element: <SystemImportPage />}],
  navigation: [{
    to: '/admin/import', label: 'import.title', permission: 'import.system', icon: 'importData', order: 88, group: 'system',
  }],
} satisfies WebFeature;
