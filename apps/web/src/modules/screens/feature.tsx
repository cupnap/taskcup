import { screenKindSchema } from '@taskcup/shared';
import type { WebFeature } from '../../feature';
import { ScreenCatalog } from './Admin';
import { ProjectScreens } from './Project';
import './settings.css';

const kinds = screenKindSchema.options;
const kindIcons = {screens: 'screen', 'screen-schemes': 'screenSchemes', 'type-screen-schemes': 'typeScreens'} as const;
const path = (kind: typeof kinds[number]) => 'admin/screens/' + kind;

export default {
  pages: kinds.map(kind => ({path: path(kind), element: <ScreenCatalog kind={kind} />})),
  navigation: kinds.map((kind, index) => ({
    to: '/' + path(kind), label: `screens.${kind}`, order: 57 + index,
    icon: kindIcons[kind], permission: 'screens.manage', group: 'issues',
  })),
  projectPages: [{
    path: 'settings/screens',
    label: 'screens.project',
    icon: 'screen',
    order: 42,
    permission: 'screens.configure',
    settingsNavigation: true,
    element: <ProjectScreens />,
  }],
} satisfies WebFeature;
