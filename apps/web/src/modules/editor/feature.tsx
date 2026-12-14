import type { WebFeature } from '../../feature';
import { TemplatesPage } from './Templates';
import { TextFieldsPage } from './TextFields';
import './style.css';

export default {
  projectPages: [
    {
      path: 'settings/text-fields', element: <TextFieldsPage/>, label: 'editor.textFields', icon: 'book',
      order: 95, permission: 'editor.manage', settingsNavigation: true,
    },
    {
      path: 'settings/checklist-templates', element: <TemplatesPage/>, label: 'editor.templates', icon: 'checkSquare',
      order: 96, permission: 'editor.manage', settingsNavigation: true,
    },
  ],
} satisfies WebFeature;
