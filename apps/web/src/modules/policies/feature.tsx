import type {WebFeature} from '../../feature';
import {PolicyAdmin} from './Admin';
import {Classification} from './Classification';
import './style.css';

export default {
  pages:[{path:'admin/policies',element:<PolicyAdmin/>}],
  navigation:[{to:'/admin/policies',label:'policies.title',icon:'settings',order:24,group:'security',permission:'policies.manage'}],
  projectPages:[{path:'settings/classification',contextPath:'classification/context',label:'policies.classification',icon:'bookmark',element:<Classification/>,
    permission:'issue.view',settingsNavigation:true,order:17}],
} satisfies WebFeature;
