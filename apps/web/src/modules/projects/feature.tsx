import type { WebFeature } from '../../feature';
import { ProjectList, ProjectCreate } from './Projects';
import { Members, Overview, Settings } from './Detail';
import { ProjectCategories, ProjectTrash } from './ProjectAdministration';
import { ProjectMigration } from './ProjectMigration';
import { ProjectWorkTypes } from './ProjectWorkTypes';
import { ProjectFeatures } from './ProjectFeatures';
import { ProjectShortcuts } from './ProjectShortcuts';
import { ProjectTemplates } from './project-templates';
export default {
  pages: [
    { path: 'admin/projects', element: <ProjectList management /> },
    { path: 'admin/projects/categories', element: <ProjectCategories /> },
    { path: 'admin/projects/templates', element: <ProjectTemplates /> },
    { path: 'admin/projects/trash', element: <ProjectTrash /> },
    { path: 'projects', element: <ProjectList /> },
    { path: 'projects/new', element: <ProjectCreate /> },
  ],
  navigation: [
    {
      to: '/admin/projects',
      label: 'projects.manageProjects',
      order: 30,
      icon: 'folder',
      permission: 'project.settings.list',
      group: 'projects',
    },
    {to:'/admin/projects/categories', label:'projects.categories', order:31, icon:'projectCategories', permission:'projects.categories.manage', group:'projects'},
    {to:'/admin/projects/templates', label:'projects.templates', order:32, icon:'projectTemplates', permission:'projects.templates.manage', group:'projects'},
    {to:'/admin/projects/trash', label:'projects.trash', order:33, icon:'projectTrash', permission:'projects.trash.view', group:'projects'},
    {
      to: '/projects',
      label: 'workspace.allProjects',
      order: 10,
      icon: 'grid',
    },
  ],
  projectPages: [
    {
      path: '',
      element: <Overview />,
      permission: 'project.view',
      label: 'projects.details',
      primary: true,
      order: 0,
      icon: 'home',
    },
    {
      path: 'settings',
      element: <Settings />,
      permission: 'project.settings.view',
      label: 'projects.settingsDetails',
      order: 0,
      icon: 'info',
      settingsNavigation: true,
    },
    {path:'settings/shortcuts', element:<ProjectShortcuts />, permission:'project.update', label:'projects.shortcuts', order:7, icon:'link', settingsNavigation:true},
    {path:'settings/migration', element:<ProjectMigration />, permission:'projects.migration', label:'projects.migration', order:9, icon:'arrow', settingsNavigation:true},
    {path:'settings/work-types', element:<ProjectWorkTypes />, permission:'project.settings.view', label:'projects.workTypes', order:6, icon:'typeScreens', settingsNavigation:true},
    {path:'settings/features', element:<ProjectFeatures />, permission:'project.settings.view', label:'projects.features', order:8, icon:'settings', settingsNavigation:true},
    {
      path: 'settings/members',
      element: <Members />,
      permission: 'project.members.view',
      label: 'projects.membersRoles',
      order: 5,
      icon: 'users',
      settingsNavigation: true,
    },
  ],
  projectRedirects: [{ from: 'members', to: 'settings/members' }],
} satisfies WebFeature;
