import type {WebFeature} from '../../feature';
import {ComponentsPage} from './Page';
import './style.css';

export default {
  projectPages: [{
    path: 'settings/components',
    contextPath: 'components/context',
    label: 'components.title',
    permission: 'components.view',
    settingsNavigation: true,
    order: 25,
    icon: 'grid',
    element: <ComponentsPage />,
  }],
} satisfies WebFeature;
