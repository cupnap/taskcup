import type {WebFeature} from '../../feature';
import {TeamDirectory} from './Directory';
import {HierarchyPage} from './Hierarchy';
import {TeamProfilePage} from './Profile';
import {hierarchyPath, peoplePath, teamsPath} from './paths';
import './style.css';

export default {
  pages: [
    {path: teamsPath.slice(1), element: <TeamDirectory />},
    {path: peoplePath.slice(1), element: <TeamDirectory people />},
    {path: 'teams/:teamId', element: <TeamProfilePage />},
    {path: hierarchyPath.slice(1), element: <HierarchyPage />},
  ],
  navigation: [
    {to: teamsPath, label: 'teams.directory', order: 25, icon: 'users'},
    {to: hierarchyPath, label: 'teams.hierarchy', order: 51, icon: 'hierarchy', permission: 'teams.hierarchy.manage', group: 'issues'},
  ],
} satisfies WebFeature;
