import type {WebFeature} from '../../feature';
import {AutomationAdmin,AutomationProject} from './Page';
import {AutomationExamples} from './Library';
import './style.css';

export default {
  pages:[{path:'admin/automation',element:<AutomationAdmin/>}],
  navigation:[{to:'/admin/automation',label:'automation.title',group:'system',order:36,permission:'automation.admin',icon:'automation'}],
  projectPages:[
    {path:'automation',label:'automation.title',order:54,icon:'automation',element:<AutomationExamples/>},
    {path:'settings/automation',contextPath:'automation/context',settingsNavigation:true,order:35,
    label:'automation.title',permission:'automation.manage',icon:'automation',element:<AutomationProject/>}],
} satisfies WebFeature;
