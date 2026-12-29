import type {WebFeature} from '../../feature';
import {TimelinePage} from './TimelinePage';
import {ProjectTimelineSettings} from './TimelineSettings';

export default {
  projectPages: [{
    path: 'timeline',
    element: <TimelinePage />,
    label: 'timeline.title',
    primary: true,
    icon: 'hierarchy',
    permission: 'issue.view',
    order: 25,
  }, {
    path: 'settings/timeline',
    element: <ProjectTimelineSettings />,
    label: 'timeline.settingsTitle',
    icon: 'calendar',
    permission: 'timeline.manage',
    order: 36,
    settingsNavigation: true,
  }],
} satisfies WebFeature;
