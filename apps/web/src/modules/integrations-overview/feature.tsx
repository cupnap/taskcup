import type { WebFeature } from '../../feature';
import { IntegrationsOverview } from './Overview';
import { ProjectDevelopment } from './ProjectDevelopment';
import { ProjectPlugins } from './ProjectPlugins';
import { overviewPermission } from './permission';
import './style.css';

export default {
  pages: [{path: 'admin/integrations', element: <IntegrationsOverview />}],
  navigation: [{
    to: '/admin/integrations', label: 'integrations-overview.navigation', icon: 'plug', order: 41,
    permission: overviewPermission, group: 'integrations',
  }],
  projectPages: [
    {
      path: 'settings/development', label: 'integrations-overview.development', icon: 'git', order: 80,
      permission: 'vcs.view', settingsNavigation: true, element: <ProjectDevelopment />,
    },
    {
      path: 'settings/plugins', label: 'integrations-overview.projectPlugins', icon: 'puzzle', order: 90,
      permission: 'project.settings.view', settingsNavigation: true, element: <ProjectPlugins />,
    },
  ],
} satisfies WebFeature;
