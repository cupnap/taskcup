import type {WebFeature} from '../../feature';
import {IssueStatePage} from './Lists';
import {DescriptionTemplatesPage} from './Templates';
import './style.css';

export default {
  projectPages:[
    {path:'issues/archive',permission:'issue.view',element:<IssueStatePage key="archive" state="archive"/>},
    {path:'issues/trash',permission:'issue-ops.trash.view',element:<IssueStatePage key="trash" state="trash"/>},
    {path:'settings/description-templates',label:'issue-ops.templates',permission:'issue-ops.templates.manage',
      settingsNavigation:true,order:28,icon:'template',element:<DescriptionTemplatesPage/>},
  ],
} satisfies WebFeature;
