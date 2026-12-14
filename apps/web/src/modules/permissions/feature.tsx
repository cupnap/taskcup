import type { WebFeature } from '../../feature';
import { Directory } from './Directory';
import { ProjectPermissions, ProjectSecurityLevels } from './Project';
import { Schemes } from './Schemes';
import { SecuritySchemeDetails, SecuritySchemes } from './SecuritySchemes';
import './style.css';
export default {
  pages: [
    { path: 'admin/permissions', element: <Schemes /> },
    { path: 'admin/permissions/directory', element: <Directory /> },
    { path: 'admin/issue-security-schemes', element: <SecuritySchemes /> },
    { path: 'admin/issue-security-schemes/:schemeId', element: <SecuritySchemeDetails /> },
  ],
  navigation: [
    {
      to: '/admin/issue-security-schemes',
      label: 'permissions.securitySchemes',
      order: 56,
      icon: 'shieldLayers',
      permission: 'permission-levels.admin',
      group: 'issues',
    },
    {
      to: '/admin/permissions/directory',
      label: 'permissions.directory',
      order: 21,
      icon: 'nodes',
      permission: ['permissions.admin', 'permission-directory.groups.delegate'],
      group: 'users',
    },
    {
      to: '/admin/permissions',
      label: 'permissions.title',
      order: 44,
      icon: 'lock',
      permission: 'permissions.admin',
      group: 'issues',
    },
  ],
  projectPages: [
    {
      path: 'settings/permissions',
      contextPath: 'permissions/context',
      element: <ProjectPermissions />,
      label: 'permissions.tab',
      order: 10,
      icon: 'lock',
      permission: 'permissions.manage',
      settingsNavigation: true,
    },
    {
      path: 'settings/security-levels',
      contextPath: 'permissions/context',
      element: <ProjectSecurityLevels />,
      label: 'permissions.levels',
      order: 15,
      icon: 'shield',
      permission: 'permissions.manage',
      settingsNavigation: true,
    },
  ],
  projectRedirects: [{ from: 'permissions', to: 'settings/permissions' }],
} satisfies WebFeature;
