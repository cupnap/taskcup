import type { WebFeature } from '../../feature';
import { MailHandlers } from './MailHandlers';
import { MailQueue } from './MailQueue';
import { MailTemplates, ProjectMailTemplates } from './MailTemplates';
import { OutgoingMail } from './OutgoingMail';
import './style.css';

export default {
  pages: [
    {path:'admin/mail', element:<OutgoingMail />}, {path:'admin/mail/queue', element:<MailQueue />},
    {path:'admin/mail/templates', element:<MailTemplates />},
  ],
  navigation: [{to: '/admin/mail', label: 'mail.title', permission: 'mail.admin', group: 'integrations', icon: 'mail', order: 42}],
  projectPages: [{
    path: 'settings/mail', contextPath: 'mail/handlers/context', label: 'mail.handlers',
    permission: 'mail.manage', icon: 'mail', order: 70, settingsNavigation: true,
    element: <MailHandlers />,
  }, {
    path: 'settings/mail/templates', contextPath: 'mail/handlers/context', label: 'mail.templates',
    permission: 'mail.manage', icon: 'mailSchedule', order: 71, settingsNavigation: true,
    element: <ProjectMailTemplates />,
  }],
} satisfies WebFeature;
