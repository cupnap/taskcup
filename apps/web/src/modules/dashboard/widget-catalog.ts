import type {ComponentProps} from 'react';
import type {DashboardWidget} from '@taskcup/shared';
import type {Icon} from '../../ui/icon';

export type CatalogKind = Exclude<DashboardWidget['kind'], 'unavailable'>;
export const widgetGroups = ['mine', 'data', 'delivery', 'content'] as const;

type CatalogEntry = {
  group: typeof widgetGroups[number];
  icon: ComponentProps<typeof Icon>['name'];
  ready?: true;
};

export const widgetCatalog: Record<CatalogKind, CatalogEntry> = {
  assigned: {group: 'mine', icon: 'checkSquare', ready: true},
  inProgress: {group: 'mine', icon: 'clock', ready: true},
  watched: {group: 'mine', icon: 'star', ready: true},
  voted: {group: 'mine', icon: 'flag', ready: true},
  favoriteFilters: {group: 'mine', icon: 'filter', ready: true},
  results: {group: 'data', icon: 'list'},
  distribution: {group: 'data', icon: 'chart'},
  createdResolved: {group: 'data', icon: 'gauge'},
  activity: {group: 'data', icon: 'bolt', ready: true},
  matrix: {group: 'data', icon: 'grid'},
  labels: {group: 'data', icon: 'bookmark'},
  calendar: {group: 'data', icon: 'calendar'},
  recentlyCreated: {group: 'data', icon: 'plus'},
  timeSince: {group: 'data', icon: 'chart'},
  averageAge: {group: 'data', icon: 'clock'},
  resolutionTime: {group: 'data', icon: 'clock'},
  timeToFirstResponse: {group: 'data', icon: 'chat'},
  averageTimeInStatus: {group: 'data', icon: 'workflow'},
  averageTimesInStatus: {group: 'data', icon: 'sync'},
  workloadPie: {group: 'data', icon: 'users'},
  heatMap: {group: 'data', icon: 'grid'},
  bubble: {group: 'data', icon: 'nodes'},
  sprintHealth: {group: 'delivery', icon: 'board'},
  roadMap: {group: 'delivery', icon: 'flag'},
  daysRemaining: {group: 'delivery', icon: 'calendar'},
  sprintBurndown: {group: 'delivery', icon: 'chart'},
  agileWallboard: {group: 'delivery', icon: 'board'},
  versionReport: {group: 'delivery', icon: 'archive'},
  projects: {group: 'content', icon: 'folder', ready: true},
  quickLinks: {group: 'content', icon: 'link', ready: true},
  richText: {group: 'content', icon: 'edit'},
  introduction: {group: 'content', icon: 'info', ready: true},
  externalPage: {group: 'content', icon: 'globe'},
  spacer: {group: 'content', icon: 'menu', ready: true},
};

export const catalogKinds = Object.keys(widgetCatalog) as CatalogKind[];
