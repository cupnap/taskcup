import type {WebFeature} from '../../feature';
import {AdminSiteSettings} from './Admin';
import {AdminLocalization} from './Localization';
import './style.css';

export default {
  pages: [
    {path: 'admin/settings', element: <AdminSiteSettings />},
    {path: 'admin/localization', element: <AdminLocalization />},
  ],
  navigation: [
    {to: '/admin/settings', label: 'admin-settings.title', icon: 'home', order: 85, group: 'system',
      permission: ['admin-settings.manage', 'admin-settings.inspect']},
    {to: '/admin/localization', label: 'admin-settings.localization', icon: 'language', order: 85.5, group: 'system',
      permission: 'admin-settings.manage'},
  ],
} satisfies WebFeature;
