import type { WebFeature } from '../../feature';
import { Auth } from './Auth';
import { Users } from './Users';
import { Profile } from './Profile';
import { DirectoryPolicyPage } from './DirectoryPolicy';
import { InviteUserPage } from './InvitePeople';
import { AdminAccessRequests, ProjectAccessRequests, RequestAccessPage } from './AccessRequests';
export default {
  publicPages: [
    { path: '/setup', element: <Auth mode="setup" key="setup" /> },
    { path: '/login', element: <Auth mode="login" key="login" /> },
    { path: '/invite', element: <Auth mode="invite" key="invite" /> },
    { path: '/reset', element: <Auth mode="reset" key="reset" /> },
    { path: '/forgot-password', element: <Auth mode="forgot" key="forgot" /> },
    { path: '/request-access', element: <RequestAccessPage /> },
  ],
  pages: [
    { path: 'admin/users', element: <Users /> },
    { path: 'admin/users/policy', element: <DirectoryPolicyPage /> },
    { path: 'admin/access-requests', element: <AdminAccessRequests /> },
    { path: 'invite-user', element: <InviteUserPage /> },
    { path: 'profile', element: <Profile /> },
  ],
  projectPages: [{
    path: 'settings/access-requests',
    label: 'identity.accessRequests',
    element: <ProjectAccessRequests />,
    permission: 'project.members.manage',
    icon: 'userPlus',
    settingsNavigation: true,
    order: 23,
  }],
  navigation: [
    {
      to: '/admin/users',
      label: 'workspace.users',
      order: 20,
      icon: 'users',
      permission: ['permission-directory.users.admin', 'admin.users.manage'],
      group: 'users',
    },
    {
      to: '/admin/access-requests',
      label: 'identity.accessRequests',
      order: 25,
      icon: 'userPlus',
      permission: ['permission-directory.users.admin', 'admin.users.manage'],
      group: 'users',
    },
    {
      to: '/admin/users/policy',
      label: 'identity.directoryPolicy',
      order: 26,
      icon: 'identityCard',
      permission: 'admin.users.manage',
      group: 'users',
    },
  ],
} satisfies WebFeature;
