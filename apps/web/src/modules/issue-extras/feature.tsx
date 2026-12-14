import type { WebFeature } from '../../feature';
import { ProfileProperties, ProjectPropertySettings } from './Properties';
import './style.css';

export default {
  profileSlot: <ProfileProperties />,
  projectPages: [{
    path: 'settings/properties', label: 'issue-extras.projectProperties', element: <ProjectPropertySettings />,
    permission: 'project.view', icon: 'list', order: 75, settingsNavigation: true,
  }],
} satisfies WebFeature;
