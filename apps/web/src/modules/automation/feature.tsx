import type {WebFeature} from '../../feature';
import {AutomationAdmin,AutomationProject} from './Page';
import './style.css';

export default {
  pages:[{path:'admin/automation',element:<AutomationAdmin/>}],
  navigation:[{to:'/admin/automation',label:'automation.title',group:'system',order:36,permission:'automation.admin',icon:'automation'}],
  projectPages:[{path:'settings/automation',contextPath:'automation/context',settingsNavigation:true,order:35,
    label:'automation.title',permission:'automation.manage',icon:'automation',element:<AutomationProject/>}],
} satisfies WebFeature;
