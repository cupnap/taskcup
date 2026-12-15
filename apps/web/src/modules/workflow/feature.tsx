import type { WebFeature } from '../../feature';
import {DemoWorkflow} from './DemoWorkflow';
import { WorkflowEditor } from './editor';
import {ProjectApprovals} from './approvals';
import { WorkflowSchemesPage } from './scheme-admin';
import { schemePath } from './scheme-api';
export default {
  pages: [
    {path: schemePath.slice(1), element: <WorkflowSchemesPage />},
    {path: schemePath.slice(1) + '/:schemeId', element: <WorkflowSchemesPage detail />},
  ],
  navigation: [{
    to: schemePath, label: 'workflow.sharedTitle', group: 'issues',
    permission: 'workflow.admin', order: 53, icon: 'workflow',
  }],
  projectPages: [
    {path:'workflow',label:'workflow.tab',order:53,icon:'workflow',element:<DemoWorkflow />},

    {
      path: 'approvals',
      label: 'workflow.approvals',
      permission: 'project.view',
      icon: 'checkSquare',
      order: 65,
      element: <ProjectApprovals />,
    },
    {
      path: 'settings/workflow',
      label: 'workflow.tab',
      permission: 'workflow.manage',
      order: 30,
      icon: 'workflow',
      settingsNavigation: true,
      element: <WorkflowEditor />,
    },
  ],
} satisfies WebFeature;
