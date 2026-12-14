import type { WebFeature } from '../../feature';
import { GlobalWebhooks, ProjectWebhooks } from './Webhooks';
import './style.css';

export default {
  pages: [{path:'admin/webhooks', element:<GlobalWebhooks/>}],
  navigation: [{to:'/admin/webhooks', label:'webhooks.title', icon:'broadcast', order:43, permission:'webhook.manage', group:'integrations'}],
  projectPages: [{
    path:'settings/webhooks', element:<ProjectWebhooks/>, label:'webhooks.title', icon:'broadcast',
    order:60, permission:'webhook.project.manage', settingsNavigation:true,
  }],
} satisfies WebFeature;
