import type {WebFeature} from '../../feature';
import {ProfileDataLinks, ProjectCalendarFeeds, SpreadsheetFeeds} from './Feeds';
import {ProjectPages} from './ProjectPages';
import {IntegrationTemplates} from './Templates';
import {PreviewSettings} from './PreviewSettings';
import {previewSettingsPath, spreadsheetPath, templatePath} from './paths';
import './style.css';

export default {
  profileSlot: <ProfileDataLinks />,
  pages: [
    {path: spreadsheetPath.slice(1), element: <SpreadsheetFeeds />},
    {path: templatePath.slice(1), element: <IntegrationTemplates />},
    {path: previewSettingsPath.slice(1), element: <PreviewSettings />},
  ],
  navigation: [
    // A token owner builds these integrations with a personal token; no administration grant is needed.
    {to: templatePath, label: 'links.templates', icon: 'template', order: 79, group: 'integrations'},
    {to: previewSettingsPath, label: 'links.previewSettings', icon: 'image', order: 61, permission: 'links.previews.manage', group: 'integrations'},
  ],
  projectPages: [
    {path: 'pages', element: <ProjectPages />, label: 'links.pages', icon: 'book', permission: 'links.pages.view', order: 55},
    {path: 'settings/calendar-feed', element: <ProjectCalendarFeeds />, label: 'links.calendar', icon: 'clock',
      permission: 'links.feeds.manage', order: 92, settingsNavigation: true},
  ],
} satisfies WebFeature;
