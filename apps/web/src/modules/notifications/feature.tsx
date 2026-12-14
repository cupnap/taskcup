import type { WebFeature } from '../../feature';
import { NotificationBell } from './NotificationBell';
import { NotificationSettings } from './NotificationSettings';
import {AdminHelper} from './Helpers';
import {ProjectNotifications, SharedNotificationSchemes} from './Schemes';
import './style.css';

export default {
  toolbarSlot: <NotificationBell />,
  profileSlot: <NotificationSettings />,
  pages: [
    {path: 'admin/notification-schemes', element: <SharedNotificationSchemes />},
    {path: 'admin/notification-helper', element: <AdminHelper key="notifications" kind="notifications" />},
    {path: 'admin/field-helper', element: <AdminHelper key="fields" kind="fields" />},
  ],
  navigation: [{
    to: '/admin/notification-schemes', label: 'notifications.schemeCatalog',
    order: 41, icon: 'bell', permission: 'notification.admin', group: 'issues',
  }, {
    to: '/admin/notification-helper', label: 'notifications.notificationHelper',
    order: 62, icon: 'notificationHelp', permission: 'notification.admin', group: 'system',
  }, {
    to: '/admin/field-helper', label: 'notifications.fieldHelper',
    order: 63, icon: 'info', permission: 'customfields.global', group: 'system',
  }],
  projectPages: [{
    path: 'settings/notifications', contextPath: 'notification-scheme/context',
    element: <ProjectNotifications />, label: 'notifications.title',
    order: 50, icon: 'bell', permission: 'notification.manage', settingsNavigation: true,
  }],
} satisfies WebFeature;
